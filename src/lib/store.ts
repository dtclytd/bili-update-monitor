// 存储层：优先用 Upstash Redis；未配置时退化为进程内内存（仅供本地开发）
//
// ⚠️ Serverless 是无状态的：每次调用都是全新进程。
//    因此线上必须配置 Redis，否则状态/历史/日志每次都会丢。
//    内存模式只是为了让本地 `npm run dev` 能跑通。

import { Redis } from "@upstash/redis";
import {
  HISTORY_MAX,
  LOGS_MAX,
  fmtTs,
  normalizeSettings,
} from "./config";
import type {
  HistoryItem,
  LogItem,
  PublishResult,
  PublishedData,
  RuntimeState,
  Settings,
  SnapshotRow,
  UpStates,
} from "./types";

export const KEY = {
  settings: "bm:settings",
  state: "bm:state",
  runtime: "bm:runtime",
  history: "bm:history",
  logs: "bm:logs",
  wbi: "bm:wbi",
  lock: "bm:lock",
  snapshot: "bm:snapshot",
  published: "bm:published",
  names: "bm:names",
  pubmarks: "bm:pubmarks",
  buvid: "bm:buvid",
  rsshub: "bm:rsshub",
  publishResult: "bm:publishresult",
} as const;

// ---------------------------------------------------------------- 底层 KV 接口

interface KV {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
  /** 仅当 key 不存在时设置；返回是否设置成功 */
  setNX(key: string, value: string, ttlSec: number): Promise<boolean>;
  mode: "redis" | "memory";
}

class RedisKV implements KV {
  mode = "redis" as const;
  private r: Redis;
  constructor(url: string, token: string) {
    this.r = new Redis({ url, token });
  }
  async get(key: string) {
    return this.r.get(key);
  }
  async set(key: string, value: string) {
    await this.r.set(key, value);
  }
  async del(key: string) {
    await this.r.del(key);
  }
  async setNX(key: string, value: string, ttlSec: number) {
    const res = await this.r.set(key, value, { nx: true, ex: ttlSec });
    return res === "OK";
  }
}

class MemoryKV implements KV {
  mode = "memory" as const;
  private m = new Map<string, { v: string; exp: number }>();
  private alive(key: string): boolean {
    const e = this.m.get(key);
    if (!e) return false;
    if (e.exp && Date.now() > e.exp) {
      this.m.delete(key);
      return false;
    }
    return true;
  }
  async get(key: string) {
    return this.alive(key) ? this.m.get(key)!.v : null;
  }
  async set(key: string, value: string) {
    this.m.set(key, { v: value, exp: 0 });
  }
  async del(key: string) {
    this.m.delete(key);
  }
  async setNX(key: string, value: string, ttlSec: number) {
    if (this.alive(key)) return false;
    this.m.set(key, { v: value, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
    return true;
  }
}

let _kv: KV | null = null;

export function getKV(): KV {
  if (_kv) return _kv;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    _kv = new RedisKV(url, token);
  } else {
    _kv = new MemoryKV();
  }
  return _kv;
}

export function storageMode(): "redis" | "memory" {
  return getKV().mode;
}

// ---------------------------------------------------------------- JSON 读写

async function readJSON<T>(key: string): Promise<T | null> {
  const kv = getKV();
  const v = await kv.get(key);
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  // @upstash/redis 可能已自动反序列化
  return v as T;
}

async function writeJSON(key: string, val: unknown): Promise<void> {
  await getKV().set(key, JSON.stringify(val));
}

// ---------------------------------------------------------------- 业务读写

export async function getSettings(): Promise<Settings> {
  const raw = await readJSON<Partial<Settings>>(KEY.settings);
  return normalizeSettings(raw);
}

export async function saveSettings(s: Settings): Promise<void> {
  await writeJSON(KEY.settings, normalizeSettings(s));
}

export async function getState(): Promise<UpStates> {
  return (await readJSON<UpStates>(KEY.state)) || {};
}

export async function saveState(st: UpStates): Promise<void> {
  await writeJSON(KEY.state, st);
}

export async function getRuntime(): Promise<RuntimeState> {
  const r = await readJSON<Partial<RuntimeState>>(KEY.runtime);
  return {
    fail_streak: r?.fail_streak ?? 0,
    alerted: r?.alerted ?? false,
    last_err: r?.last_err ?? "",
    last_run: r?.last_run ?? 0,
    last_ok: r?.last_ok ?? 0,
    last_total: r?.last_total ?? 0,
    last_status: r?.last_status ?? "never",
  };
}

export async function saveRuntime(r: RuntimeState): Promise<void> {
  await writeJSON(KEY.runtime, r);
}

export async function getHistory(): Promise<HistoryItem[]> {
  return (await readJSON<HistoryItem[]>(KEY.history)) || [];
}

/** 把新记录插到最前，并截断到上限 */
export async function pushHistory(items: HistoryItem[]): Promise<void> {
  if (!items.length) return;
  const cur = await getHistory();
  const next = [...items.slice().reverse(), ...cur].slice(0, HISTORY_MAX);
  await writeJSON(KEY.history, next);
}

export async function clearHistory(): Promise<void> {
  await writeJSON(KEY.history, []);
}

/** 按键删除若干条更新记录（key = `${ts}|${bvid || url || title}`，与面板 histKey 同式）；返回被删的行 */
export async function removeHistory(keys: string[]): Promise<HistoryItem[]> {
  if (!keys.length) return [];
  const set = new Set(keys);
  const cur = await getHistory();
  const removedItems = cur.filter((h) => set.has(`${h.ts}|${h.bvid || h.url || h.title}`));
  if (!removedItems.length) return [];
  await writeJSON(
    KEY.history,
    cur.filter((h) => !set.has(`${h.ts}|${h.bvid || h.url || h.title}`))
  );
  return removedItems;
}

/** 人工修改某条更新记录的标题（存到 title_edit，不动原始 title；空串=还原）。
 *  返回更新后的条目 + 修改前的旧值（发布数据同步时用于匹配上次已同步的标题） */
export async function editHistoryTitle(
  key: string,
  title: string
): Promise<{ item: HistoryItem | null; prevEdit: string }> {
  const cur = await getHistory();
  const item = cur.find((h) => `${h.ts}|${h.bvid || h.url || h.title}` === key);
  if (!item) return { item: null, prevEdit: "" };
  const prevEdit = item.title_edit || "";
  const t = title.trim();
  if (t && t !== item.title) item.title_edit = t;
  else delete item.title_edit;
  await writeJSON(KEY.history, cur);
  return { item, prevEdit };
}

export async function getLogs(): Promise<LogItem[]> {
  return (await readJSON<LogItem[]>(KEY.logs)) || [];
}

/** 追加日志（新日志在最前），截断到上限 */
export async function appendLogs(items: LogItem[]): Promise<void> {
  if (!items.length) return;
  const cur = await getLogs();
  const next = [...items.slice().reverse(), ...cur].slice(0, LOGS_MAX);
  await writeJSON(KEY.logs, next);
}

export async function clearLogs(): Promise<void> {
  await writeJSON(KEY.logs, []);
}

/** 最近一次检查的监控列表快照（供面板展示） */
export async function getSnapshot(): Promise<SnapshotRow[]> {
  return (await readJSON<SnapshotRow[]>(KEY.snapshot)) || [];
}

export async function saveSnapshot(rows: SnapshotRow[]): Promise<void> {
  await writeJSON(KEY.snapshot, rows);
}

/** 「发布」保存的视频 JSON（发布数据页签展示，公开接口读取） */
export async function getPublished(): Promise<PublishedData> {
  const d = await readJSON<PublishedData>(KEY.published);
  return d && Array.isArray(d.videos) ? d : { updatedAt: "", count: 0, videos: [] };
}

export async function savePublished(d: PublishedData): Promise<void> {
  await writeJSON(KEY.published, d);
}

// WBI 密钥缓存（30 分钟），减少一次 nav 请求
export async function getWbiCache(): Promise<{ key: string; ts: number } | null> {
  return readJSON<{ key: string; ts: number }>(KEY.wbi);
}

export async function setWbiCache(key: string, ts: number): Promise<void> {
  await writeJSON(KEY.wbi, { key, ts });
}

// ---------------------------------------------------------------- 设备指纹缓存

/**
 * 无 Cookie 时用的设备指纹缓存。
 *
 * ⚠️ 每轮都换新的 buvid3 会被 B站 当成「陌生设备」，风控评分更高。
 *    这里把首次生成的 buvid3/buvid4 持久化，让它在各轮之间保持一致。
 */
export async function getBuvidCache(): Promise<{ buvid3: string; buvid4: string } | null> {
  return readJSON<{ buvid3: string; buvid4: string }>(KEY.buvid);
}

export async function setBuvidCache(buvid3: string, buvid4: string): Promise<void> {
  await writeJSON(KEY.buvid, { buvid3, buvid4 });
}

// ---------------------------------------------------------------- RSSHub 熔断

/** RSSHub 连续失败多少次后熔断 */
export const RSSHUB_FAIL_LIMIT = 5;
/** 熔断冷却时长（毫秒） */
export const RSSHUB_COOLDOWN_MS = 60 * 60 * 1000;

export interface RsshubBreaker {
  fails: number;
  until: number;
}

export async function getRsshubBreaker(): Promise<RsshubBreaker | null> {
  return readJSON<RsshubBreaker>(KEY.rsshub);
}

export async function setRsshubBreaker(b: RsshubBreaker): Promise<void> {
  await writeJSON(KEY.rsshub, b);
}

// ---------------------------------------------------------------- 最近一次发布结果

/** 最近一次「发布任务」的结果（面板顶部卡片展示用），只保留最新一条 */
export async function getPublishResult(): Promise<PublishResult | null> {
  return readJSON<PublishResult>(KEY.publishResult);
}

export async function setPublishResult(r: PublishResult): Promise<void> {
  await writeJSON(KEY.publishResult, r);
}

// ---------------------------------------------------------------- 频道名缓存

/** 名称缓存上限：只保留最近写入的这么多条，防止无限增长 */
const NAMES_MAX = 500;

/**
 * 频道名缓存（mid -> 名称）。
 * 设置页添加新链接时用它实时显示名称；抓到的名字写回这里，
 * 下次直接命中、不再重复抓取。抓不到的不写，留待下次重试。
 */
export async function getNameCache(): Promise<Record<string, string>> {
  const d = await readJSON<Record<string, string>>(KEY.names);
  return d && typeof d === "object" ? d : {};
}

/** 批量写入名称缓存（覆盖同名键）；无变化时不写库 */
export async function setNameCacheBulk(pairs: [string, string][]): Promise<void> {
  if (!pairs.length) return;
  const cur = await getNameCache();
  let changed = false;
  for (const [mid, name] of pairs) {
    if (mid && name && cur[mid] !== name) {
      cur[mid] = name;
      changed = true;
    }
  }
  if (!changed) return;
  const keys = Object.keys(cur);
  if (keys.length > NAMES_MAX) {
    const trimmed: Record<string, string> = {};
    for (const k of keys.slice(-NAMES_MAX)) trimmed[k] = cur[k];
    await writeJSON(KEY.names, trimmed);
  } else {
    await writeJSON(KEY.names, cur);
  }
}

// ---------------------------------------------------------------- 「已发布」标记

/** 已发布标记上限（保留最近写入的这么多条） */
const PUBMARKS_MAX = 2000;

/**
 * 「已发布」标记：视频 ID -> 标记时间（东八区 "MM-DD HH:MM"）。
 * 由外部发布程序（头条号工具）发布成功后调 `/api/published-mark` 写入，
 * 面板「更新记录」据此在标题前显示【已发布】。
 * 注意：这是**持久**记录（不会被「发布数据」的清空/覆盖影响）。
 */
export async function getPublishedMarks(): Promise<Record<string, string>> {
  const d = await readJSON<Record<string, string>>(KEY.pubmarks);
  return d && typeof d === "object" ? d : {};
}

/** 打标记（已存在的会刷新时间）；返回本次新增数与标记总数 */
export async function addPublishedMarks(
  ids: string[]
): Promise<{ added: number; total: number }> {
  const cur = await getPublishedMarks();
  const ts = fmtTs(Math.floor(Date.now() / 1000));
  let added = 0;
  for (const raw of ids) {
    const id = String(raw || "").trim();
    if (!id) continue;
    if (!(id in cur)) added++;
    cur[id] = ts;
  }
  const keys = Object.keys(cur);
  let out = cur;
  if (keys.length > PUBMARKS_MAX) {
    out = {};
    for (const k of keys.slice(-PUBMARKS_MAX)) out[k] = cur[k];
  }
  await writeJSON(KEY.pubmarks, out);
  return { added, total: Object.keys(out).length };
}

/** 取消标记（要重发某条时清掉它）；返回取消数量 */
export async function removePublishedMarks(ids: string[]): Promise<number> {
  const cur = await getPublishedMarks();
  let removed = 0;
  for (const raw of ids) {
    const id = String(raw || "").trim();
    if (id && id in cur) {
      delete cur[id];
      removed++;
    }
  }
  if (removed) await writeJSON(KEY.pubmarks, cur);
  return removed;
}

// ---------------------------------------------------------------- 并发锁

/**
 * 抢一个带 TTL 的锁，避免两次调用重叠（cron 与手动触发撞车）。
 * 返回 lockId；拿不到返回 null。
 */
export async function acquireLock(ttlSec = 600): Promise<string | null> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const ok = await getKV().setNX(KEY.lock, id, ttlSec);
  return ok ? id : null;
}

export async function releaseLock(id: string): Promise<void> {
  const kv = getKV();
  const cur = await kv.get(KEY.lock);
  if (cur === id) await kv.del(KEY.lock);
}

export async function getLockHolder(): Promise<string | null> {
  const v = await getKV().get(KEY.lock);
  return v === null || v === undefined ? null : String(v);
}
