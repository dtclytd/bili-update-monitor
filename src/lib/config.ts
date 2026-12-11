// 常量、默认配置、各类解析函数 —— 与桌面版 bili_monitor.py 保持一致

import type { Channel, ChannelType, Platform, Settings, UpEntry } from "./types";

export const APP_NAME = "B站更新监控";
export const APP_VER = "1.0";

/** 支持的推送通道：类型 -> 显示名 */
export const PUSH_TYPES: Record<string, string> = {
  bark: "Bark（iOS）",
  serverchan: "Server酱",
  wecom: "企业微信群机器人",
  dingtalk: "钉钉群机器人",
  webhook: "自定义 Webhook",
};

export const PUSH_HINT =
  "每行一个地址，类型自动识别；也可写成「类型 地址」强制指定";

/** 连续这么多轮一个都没抓到时，推一条告警（避免默默失效） */
export const FAIL_ALERT_ROUNDS = 5;

/** 每个 UP 主保留的「见过」bvid 上限 */
export const SEEN_MAX = 20;

/** 更新记录保留上限 */
export const HISTORY_MAX = 200;

/** 日志保留上限 */
export const LOGS_MAX = 300;

/** 默认轮询周期（小时）—— 用户要求：每 5 小时 */
export const DEFAULT_INTERVAL_HOURS = 5;

export const DEFAULT_SETTINGS: Settings = {
  up_text: "https://space.bilibili.com/482019617/upload/video\n",
  channels: [{ type: "bark", target: "" }],
  cookie: "",
  fail_alert: true,
  interval_hours: DEFAULT_INTERVAL_HOURS,
  notify_enabled: true,
  ai_key: "",
};

// ---------------------------------------------------------------- UP 链接解析

/**
 * 从多行文本解析出 [{platform, mid, alias}]。
 * B站支持：网页版空间 / 移动版空间 / 纯 mid / mid=xxx，并兼容「备注名 + 链接」的写法。
 * YouTube 支持：channel/UCxxx、@handle（保存/检查时会解析成频道 ID）、纯 UC ID。
 */
export function parseUpLines(text: string): UpEntry[] {
  const out: UpEntry[] = [];
  const seen = new Set<string>();
  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    let platform: Platform = "bilibili";
    let mid = "";
    let m: RegExpMatchArray | null;

    // YouTube 频道：channel/UCxxx（ID 就绪）
    m = line.match(/(?:[a-z0-9-]+\.)*youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/);
    if (m) {
      platform = "youtube";
      mid = m[1];
    }
    // YouTube 频道：@handle（RSS 只认 UC ID，handle 会在保存/检查时解析）
    if (!mid) {
      m = line.match(/(?:[a-z0-9-]+\.)*youtube\.com\/@([A-Za-z0-9._-]+)/);
      if (m) {
        platform = "youtube";
        mid = "@" + m[1];
      }
    }
    // YouTube：纯频道 ID
    if (!mid) {
      m = line.match(/^(UC[0-9A-Za-z_-]{22})$/);
      if (m) {
        platform = "youtube";
        mid = m[1];
      }
    }
    // B站
    if (!mid) {
      m =
        line.match(/space\.bilibili\.com\/(\d+)/) ||          // 网页版
        line.match(/bilibili\.com\/space\/(\d+)/) ||          // 移动版 m.bilibili.com/space/xxx
        line.match(/^(\d{4,})$/) ||                           // 纯 mid
        line.match(/\bmid[=:]\s*(\d+)/);                      // mid=xxx
      if (m) {
        platform = "bilibili";
        mid = m[1];
      }
    }
    if (!mid) continue;

    let rest = line.replace(/https?:\/\/\S+/g, " ");
    rest = rest.replace(m![0], " ");
    rest = rest.replace(/\bmid[=:]\s*\d+/g, " ");
    rest = rest.replace(/^[\s\t|·\-,;；\/]+|[\s\t|·\-,;；\/]+$/g, "");
    if (
      [
        "upload/video", "video", "videos", "index", "dynamic", "favlist",
        "streams", "shorts", "live", "featured", "community", "playlists",
        "home", "about",
      ].includes(rest.toLowerCase())
    ) {
      rest = "";
    }
    if (seen.has(mid)) continue;
    seen.add(mid);
    out.push({ platform, mid, alias: rest });
  }
  return out;
}

/** 找出「看起来是链接、但没解析出 UP 主」的行，避免静默丢弃 */
export function unparsedUrlLines(text: string): string[] {
  const bad: string[] = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/https?:\/\/|b23\.tv/.test(line) && parseUpLines(line).length === 0) {
      bad.push(line);
    }
  }
  return bad;
}

// ---------------------------------------------------------------- 推送通道解析

/** 从一行地址里自动识别通道类型 */
export function detectChannel(line: string): Channel | null {
  const s = (line || "").trim();
  if (!s || s.startsWith("#")) return null;
  const low = s.toLowerCase();
  if (low.includes("api.day.app")) return { type: "bark", target: s };
  if (low.startsWith("sct") || low.includes("sctapi.ftqq.com"))
    return { type: "serverchan", target: s };
  if (low.includes("qyapi.weixin.qq.com")) return { type: "wecom", target: s };
  if (low.includes("oapi.dingtalk.com")) return { type: "dingtalk", target: s };
  if (low.startsWith("http://") || low.startsWith("https://"))
    return { type: "webhook", target: s };
  return null;
}

/** 解析推送通道配置（每行一个，支持「类型 地址」强制指定） */
export function parseChannels(text: string): Channel[] {
  const out: Channel[] = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    const s = raw.trim();
    if (!s || s.startsWith("#")) continue;
    const m = /^([A-Za-z]+)\s*[|: ]\s*(\S.*)$/.exec(s);
    if (m && PUSH_TYPES[m[1].toLowerCase()]) {
      out.push({ type: m[1].toLowerCase() as ChannelType, target: m[2].trim() });
      continue;
    }
    const d = detectChannel(s);
    if (d) out.push(d);
  }
  return out;
}

/** 找出看起来像推送地址、但没识别出来的行 */
export function unparsedChannelLines(text: string): string[] {
  const bad: string[] = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    const s = raw.trim();
    if (!s || s.startsWith("#")) continue;
    if (parseChannels(s).length === 0) bad.push(s);
  }
  return bad;
}

/** 把通道列表还原成多行文本 */
export function channelsText(chans: Channel[] | undefined): string {
  if (!chans || !chans.length) return "";
  return chans.map((c) => c.target).join("\n") + "\n";
}

// ---------------------------------------------------------------- 工具

/** 完全编码（等价于 Python 的 quote(s, safe="")） */
function quoteAll(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

/**
 * 拼 Bark 推送地址（与桌面版 build_bark_url 等价）。
 * 只填域名（没 Key）时返回 null，避免拼出无意义地址。
 */
export function buildBarkUrl(raw: string, title: string, body: string): string | null {
  let s = (raw || "").trim();
  if (!s) return null;
  if (!s.toLowerCase().startsWith("http")) {
    s = "https://api.day.app/" + s.replace(/^\/+|\/+$/g, "");
  }
  const base = s.replace(/\/+$/, "");
  const parts = base.split("/");
  // 去掉用户可能残留的占位文案（含中文的段）
  const segs = parts.slice(3).filter((x) => x && !/[\u4e00-\u9fff]/.test(x));
  if (!segs.length) return null;
  const cleanBase = parts.slice(0, 3).concat(segs).join("/");
  const q = new URLSearchParams({ group: "B站监控", level: "active" }).toString();
  return `${cleanBase}/${quoteAll(title)}/${quoteAll(body)}?${q}`;
}

/** 时间戳 -> "MM-DD HH:MM"（本地时区，Vercel 默认 UTC，这里按需改） */
export function fmtTs(ts: number, tzOffsetMinutes = 480): string {
  if (!ts) return "";
  const d = new Date((ts + tzOffsetMinutes * 60) * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 时间戳 -> "HH:MM:SS"（按东八区） */
export function fmtClock(ts: number, tzOffsetMinutes = 480): string {
  if (!ts) return "--:--:--";
  const d = new Date((ts + tzOffsetMinutes * 60) * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** 过滤出合法的通道条目（PUT 可直接传数组，不能让垃圾数据混进存储） */
function validChannels(chans: unknown): Channel[] {
  if (!Array.isArray(chans)) return [];
  return chans.filter(
    (c): c is Channel =>
      !!c &&
      typeof c === "object" &&
      typeof (c as Channel).type === "string" &&
      (c as Channel).type in PUSH_TYPES &&
      typeof (c as Channel).target === "string"
  );
}

/**
 * 合并两段 Cookie 字符串：新值覆盖同名键，旧键保留。
 * 用于扫码登录时只更新 SESSDATA 等关键字段、不覆盖用户手动粘贴的完整 Cookie。
 */
export function mergeCookies(oldCookie: string, newCookie: string): string {
  const map = new Map<string, string>();
  for (const part of (oldCookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const part of (newCookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * 从 Cookie 里读 `bili_ticket_expires`（秒级时间戳）。
 *
 * bili_ticket 是 B站 新版风控凭据，有效期约 3 天。Cookie 放久了它会过期，
 * 而**过期后风控（-352）明显更容易命中** —— 续签接口的 key_id 会轮换，
 * 服务端没法稳定自动续签，所以这里只负责把「已过期」检测出来并提示用户重新复制 Cookie。
 * 解析不出返回 0。
 */
export function cookieTicketExpiry(cookie: string): number {
  const m = /(?:^|;\s*)bili_ticket_expires=(\d+)/.exec(cookie || "");
  if (!m) return 0;
  return parseInt(m[1], 10) || 0;
}

/** 把设置对象补全成完整 Settings（容错旧字段 / 缺字段） */
export function normalizeSettings(raw: Partial<Settings> | null | undefined): Settings {
  const r = raw || {};
  let channels = validChannels(r.channels);
  if (channels.length === 0) {
    channels = [{ type: "bark", target: "" }];
  }
  return {
    up_text: typeof r.up_text === "string" ? r.up_text : DEFAULT_SETTINGS.up_text,
    channels,
    cookie: typeof r.cookie === "string" ? r.cookie : "",
    fail_alert: r.fail_alert !== false,
    interval_hours:
      typeof r.interval_hours === "number" && r.interval_hours > 0
        ? r.interval_hours
        : DEFAULT_INTERVAL_HOURS,
    // 旧配置没有这个字段：默认开启，保持原有「有更新就推送」的行为
    notify_enabled: r.notify_enabled !== false,
    // 旧配置没有 AI Key：空串表示「AI标题」按钮会提示先配置
    ai_key: typeof r.ai_key === "string" ? r.ai_key : "",
  };
}
