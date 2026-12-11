// B站客户端：WBI 签名 + 多接口降级 + 「接口记忆」
// 逐条对应桌面版 bili_monitor.py 的 BiliClient，逻辑保持一致。

import { createHash } from "crypto";
import {
  RSSHUB_COOLDOWN_MS,
  RSSHUB_FAIL_LIMIT,
  getBuvidCache,
  getRsshubBreaker,
  getWbiCache,
  setBuvidCache,
  setRsshubBreaker,
  setWbiCache,
} from "./store";
import type { VideoInfo } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** WBI mixin key 重排表（与官方一致，勿改） */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

export class RiskControlError extends Error {}

/** 单个外呼请求的超时：Serverless 里绝不能让一个请求无限挂起 */
const REQ_TIMEOUT_MS = 10000;

/**
 * 命中风控后的冷却时长（毫秒）。
 * 冷却期内 latestVideo 只探测前两个接口、且每个只打一次，
 * 把请求量压到最低，等风控评分自然回落。
 */
const RISK_COOLDOWN_MS = Number(process.env.BILI_RISK_COOLDOWN_MS || 60000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

/** 签名时剔除这几个字符（与官方 wbi 算法一致） */
const filterSpecials = (s: string) => s.replace(/[!'()*]/g, "");

/** 与 Python urlencode(quote_plus) 等价的编码 */
const encodePair = (k: string, v: string) =>
  `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/%20/g, "+")}`;

const randHex = (n: number, upper = false) => {
  const pool = upper ? "0123456789ABCDEF" : "0123456789abcdef";
  let s = "";
  for (let i = 0; i < n; i++) s += pool[Math.floor(Math.random() * pool.length)];
  return s;
};

const randUuid = () =>
  `${randHex(8)}-${randHex(4)}-${randHex(4)}-${randHex(5)}-${randHex(12)}${randHex(5)}`;

const randBuvid = () =>
  `${randHex(8, true)}-${randHex(4, true)}-${randHex(4, true)}-${randHex(5, true)}${randHex(5, true)}infoc`;

const randLsid = () => `${randHex(8, true)}_${Date.now().toString(16).toUpperCase()}`;

/** 递归查找包含 bvid 的对象 */
function findArchive(obj: any): any {
  if (obj && typeof obj === "object") {
    if (typeof obj.bvid === "string" && obj.bvid.startsWith("BV")) return obj;
    for (const v of Object.values(obj)) {
      const r = findArchive(v);
      if (r) return r;
    }
  }
  return null;
}

function findAuthorName(obj: any): string {
  if (obj && typeof obj === "object") {
    const n = obj.name || obj.uname;
    if (typeof n === "string" && n) return n;
    for (const v of Object.values(obj)) {
      const r = findAuthorName(v);
      if (r) return r;
    }
  }
  return "";
}

/**
 * 从「空间动态」接口的 items 里挑出**最新一条视频投稿**。
 *
 * ⚠️ 不能简单取「第一条 AV」：动态流会把**置顶**项排在最前面，而置顶的往往是
 *    UP 很久以前的老视频。早期实现直接取第一条，于是「最新视频」被置顶的旧视频
 *    永远顶住 —— 叠加接口记忆（记住上次成功的来源）后，这个错误来源被反复优先
 *    使用，就再也发现不了新视频了。
 *
 * ✅ 正确做法：按**发布时间取最新的一条**。
 *    - 置顶的是旧视频 → 它的发布时间小，选不中，不影响；
 *    - 置顶的恰是最新视频 → 它的发布时间最大，能被正确选中（所以不能一律跳过置顶）。
 *    同时也兜底了动态流顺序异常的情况。
 */
export function pickLatestArchive(items: any[]): VideoInfo | null {
  let best: VideoInfo | null = null;
  let bestTs = -1;
  let name = "";
  for (const it of items || []) {
    const modules = it?.modules || {};
    if (!name) {
      const ma = modules?.module_author || {};
      if (typeof ma.name === "string") name = ma.name;
    }
    if (it?.type !== "DYNAMIC_TYPE_AV") continue; // 只看投稿视频，跳过转发/图文
    const md = modules?.module_dynamic || {};
    const arch = md?.major?.archive || findArchive(it);
    if (!arch || !arch.bvid) continue;
    // 发布时间：优先取视频自身的 pubdate（不受「置顶」影响），退回动态的 pub_ts
    let pub = 0;
    for (const src of [arch, modules?.module_author || {}]) {
      const n = parseInt(String(src?.pubdate ?? src?.pub_ts ?? 0), 10);
      if (Number.isFinite(n) && n) {
        pub = n;
        break;
      }
    }
    const info: VideoInfo = {
      bvid: arch.bvid || "",
      title: arch.title || "",
      pub_ts: pub,
      name: name || findAuthorName(arch),
      src: "空间动态",
      // 动态接口的时长有两种形态：duration（秒）或 duration_text（"MM:SS"）
      duration:
        Number(arch.duration) > 0
          ? Number(arch.duration)
          : parseLen(arch.duration_text) || undefined,
    };
    if (pub > bestTs) {
      bestTs = pub;
      best = info;
    }
  }
  return best;
}

/** "MM:SS" / "H:MM:SS" → 秒；解析不出返回 0 */
function parseLen(s: any): number {
  const parts = String(s || "")
    .split(":")
    .map((x) => parseInt(x, 10) || 0);
  if (!parts.length || parts.every((x) => !x)) return 0;
  let sec = 0;
  for (const p of parts) sec = sec * 60 + p;
  return sec;
}

/**
 * 把 b23.tv 短链展开成真实地址（B站 App 分享出来的一般都是短链）。
 * 依次尝试：跟随重定向后的最终 URL → 响应体里的 space.bilibili.com 链接。
 * 拿不到就返回空串（调用方会原样保留，并在检查时给出提示）。
 */
export async function resolveShortLink(url: string, timeoutMs = 8000): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const finalUrl = r.url || "";
    if (/space\.bilibili\.com\/\d+/.test(finalUrl)) return finalUrl;
    const text = await r.text();
    const m =
      /https?:\/\/space\.bilibili\.com\/\d+/.exec(finalUrl) ||
      /https?:\/\/space\.bilibili\.com\/\d+/.exec(text) ||
      /https?:\/\/m\.bilibili\.com\/space\/(\d+)/.exec(finalUrl) ||
      /https?:\/\/m\.bilibili\.com\/space\/(\d+)/.exec(text);
    if (!m) return "";
    return m[0].startsWith("http") ? m[0] : `https://space.bilibili.com/${m[1]}`;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

/** 把文本里的 b23.tv 短链就地展开；展开失败的原样保留（后面会给出提示） */
export async function expandShortLinks(text: string): Promise<string> {
  const src = text || "";
  const urls = Array.from(new Set(src.match(/https?:\/\/b23\.tv\/[A-Za-z0-9]+/g) || []));
  if (!urls.length) return src;
  const pairs = await Promise.all(
    urls.map(async (u) => [u, await resolveShortLink(u)] as const)
  );
  let out = src;
  for (const [u, target] of pairs) {
    if (target) out = out.split(u).join(target);
  }
  return out;
}

/** BV 号（BV + 10 位） */
const BVID_RE = /BV[0-9A-Za-z]{10}/;

/**
 * 把各种写法解析成 B站视频的 **BV 号**：
 * BV 号本身 / `bilibili.com/video/...` 链接 / `b23.tv` 短链 / `av123` 链接。
 * 需要时跟随一次重定向（并从落地页里找 BV 号）；解析不出返回空串。
 * 用于「发布数据」页手动添加一条视频链接。
 */
export async function resolveBiliVideoId(input: string): Promise<string> {
  const s = (input || "").trim();
  if (!s) return "";
  const direct = s.match(BVID_RE);
  if (direct) return direct[0];

  let url = s;
  if (!/^https?:\/\//i.test(url)) {
    if (/^b23\.tv\//i.test(url) || /^(www\.)?bilibili\.com\//i.test(url)) url = "https://" + url;
    else if (/^av\d+$/i.test(url)) url = `https://www.bilibili.com/video/${url}`;
    else return "";
  }
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
    });
    const m = (r.url || "").match(BVID_RE);
    if (m) return m[0];
    const text = await r.text();
    const m2 = text.match(BVID_RE);
    return m2 ? m2[0] : "";
  } catch {
    return "";
  }
}

/** 取单个视频的标题/UP名/时长（发布数据手动添加时自动填表用）；失败返回 null */
export async function fetchBiliVideoMeta(
  bvid: string
): Promise<{ title: string; up: string; duration: number } | null> {
  try {
    const r = await fetch(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      {
        headers: { "User-Agent": UA, Referer: `https://www.bilibili.com/video/${bvid}` },
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      }
    );
    const j: any = await r.json();
    if (j?.code !== 0 || !j?.data) return null;
    const d = j.data;
    return {
      title: String(d.title || ""),
      up: String(d.owner?.name || ""),
      duration: parseInt(String(d.duration ?? 0), 10) || 0,
    };
  } catch {
    return null;
  }
}

export class BiliClient {
  private cookies = new Map<string, string>();
  private mixinKey = "";
  private keyTs = 0;
  private ready = false;
  private cookieRaw = "";
  /** 初始化去重：并发调用时只跑一次 bootstrap */
  private bootPromise: Promise<void> | null = null;
  /** 用户 Cookie 里自带的字段名：这些一律不覆盖（见 doBootstrap 注释） */
  private userKeys = new Set<string>();
  /** 风控冷却截止时间戳（毫秒）：冷却期内只做「少量探测」，不再多策略连打 */
  private riskUntil = 0;

  constructor(cookie = "") {
    this.cookieRaw = (cookie || "").trim();
  }

  /** 当前是否处于风控冷却期 */
  inRiskCooldown(): boolean {
    return Date.now() < this.riskUntil;
  }

  /**
   * 命中风控（-352 / -412 / 空列表软风控）后进入冷却。
   *
   * ⚠️ 实测结论：-352 是按 IP 打分的，**一旦连续命中就具有粘性** ——
   *    之后哪怕指纹完全正确、签名完全正确的请求也会持续被拦。
   *    所以命中后必须立刻降速，继续密集重试只会让整轮里后面的 UP 一起失败。
   */
  private noteRisk(): void {
    this.riskUntil = Date.now() + RISK_COOLDOWN_MS;
  }

  // ---------------- Cookie 管理 ----------------

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  private absorbSetCookie(res: Response): void {
    let list: string[] = [];
    const h = res.headers as any;
    try {
      if (typeof h.getSetCookie === "function") list = h.getSetCookie();
      else {
        const sc = res.headers.get("set-cookie");
        if (sc) list = [sc];
      }
    } catch {
      /* ignore */
    }
    for (const line of list) {
      const first = line.split(";")[0];
      const eq = first.indexOf("=");
      if (eq > 0) {
        const k = first.slice(0, eq).trim();
        const v = first.slice(eq + 1).trim();
        // 用户 Cookie 自带的字段不覆盖：服务端下发的可能与用户的 SESSDATA 不是一套指纹
        if (k && !this.userKeys.has(k)) this.cookies.set(k, v);
      }
    }
  }

  private headers(referer?: string): Record<string, string> {
    const h: Record<string, string> = {
      "User-Agent": UA,
      Accept: "*/*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Origin: "https://space.bilibili.com",
      "sec-ch-ua": '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-site",
    };
    const ck = this.cookieHeader();
    if (ck) h["Cookie"] = ck;
    if (referer) h["Referer"] = referer;
    return h;
  }

  // ---------------- 会话初始化 ----------------

  async bootstrap(): Promise<void> {
    if (this.ready) return;
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = this.doBootstrap();
    try {
      await this.bootPromise;
    } finally {
      this.bootPromise = null;
    }
  }

  private async doBootstrap(): Promise<void> {
    if (this.ready) return;
    if (this.cookieRaw) {
      for (const part of this.cookieRaw.replace(/\n/g, ";").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) {
          const k = part.slice(0, i).trim();
          this.cookies.set(k, part.slice(i + 1).trim());
          if (k) this.userKeys.add(k);
        }
      }
    }
    try {
      const r = await fetch("https://www.bilibili.com/", {
        headers: { "User-Agent": UA },
        redirect: "follow",
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      });
      this.absorbSetCookie(r);
    } catch {
      /* ignore */
    }
    try {
      const r = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
        headers: this.headers(),
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      });
      this.absorbSetCookie(r);
      const j: any = await r.json();
      const d = j?.data || {};
      if (d.b_3) this.fill("buvid3", d.b_3);
      if (d.b_4) this.fill("buvid4", d.b_4);
    } catch {
      /* ignore */
    }

    // ⚠️ 关键：**绝不覆盖用户 Cookie 里自带的指纹字段**。
    //    用户是从浏览器复制的整份 Cookie，其中 buvid3 / buvid4 / _uuid / b_lsid / b_nut
    //    与 SESSDATA 是同一个「设备 + 会话」的一组指纹。早期实现无条件用随机值覆盖它们，
    //    结果是「已登录的会话 + 每轮都变的陌生设备」这种高风险组合，-352 明显更多。
    //    没有 Cookie 时（纯匿名）才需要自己补，并且要**跨轮保持稳定**。
    const cached = await getBuvidCache().catch(() => null);
    this.fill("buvid3", cached?.buvid3 || randBuvid());
    this.fill("buvid4", cached?.buvid4 || "");
    this.fill("b_nut", String(Math.floor(Date.now() / 1000)));
    this.fill("_uuid", randUuid());
    this.fill("b_lsid", randLsid());
    this.fill("CURRENT_FNVAL", "4048");

    // 匿名模式下把生成出来的指纹存下来，下一轮继续用同一个（稳定设备身份）
    if (!this.cookieRaw) {
      const b3 = this.cookies.get("buvid3") || "";
      const b4 = this.cookies.get("buvid4") || "";
      if (b3 && (!cached || cached.buvid3 !== b3)) {
        await setBuvidCache(b3, b4).catch(() => {});
      }
    }

    this.ready = true;
  }

  /** 只在「用户没提供、且当前还没有」时写入，避免覆盖用户 Cookie 的指纹 */
  private fill(k: string, v: string): void {
    if (!v) return;
    if (this.userKeys.has(k)) return;
    if (this.cookies.get(k)) return;
    this.cookies.set(k, v);
  }

  // ---------------- WBI 签名 ----------------

  private async ensureWbi(): Promise<void> {
    await this.bootstrap();
    const now = Math.floor(Date.now() / 1000);
    if (this.mixinKey && now - this.keyTs < 1800) return;

    const cached = await getWbiCache();
    if (cached && cached.key && now - cached.ts < 1800) {
      this.mixinKey = cached.key;
      this.keyTs = cached.ts;
      return;
    }

    const nav: any = await this.getJSON("https://api.bilibili.com/x/web-interface/nav");
    const wbi = nav?.data?.wbi_img || {};
    const img = String(wbi.img_url || "").split("/").pop()?.split(".")[0] || "";
    const sub = String(wbi.sub_url || "").split("/").pop()?.split(".")[0] || "";
    if (!img || !sub) throw new Error("无法获取 wbi 密钥");
    const orig = img + sub;
    this.mixinKey = MIXIN_KEY_ENC_TAB.map((i) => orig[i]).join("").slice(0, 32);
    this.keyTs = now;
    await setWbiCache(this.mixinKey, this.keyTs);
  }

  private sign(params: Record<string, string | number>): Record<string, string> {
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) p[k] = String(v);
    p["wts"] = String(Math.floor(Date.now() / 1000));
    const query = Object.keys(p)
      .sort()
      .map((k) => encodePair(k, filterSpecials(p[k])))
      .join("&");
    p["w_rid"] = md5(query + this.mixinKey);
    return p;
  }

  // ---------------- 基础请求 ----------------

  private async getJSON(
    url: string,
    params?: Record<string, string>,
    referer?: string,
    tries = 3
  ): Promise<any> {
    const qs = params ? "?" + new URLSearchParams(params).toString() : "";
    let last = "未知错误";
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetch(url + qs, {
          headers: this.headers(referer),
          signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
        });
        this.absorbSetCookie(r);
        if ([403, 412, 429].includes(r.status)) {
          // 风控，重试没有意义，直接放弃这条策略
          throw new RiskControlError(`HTTP ${r.status} 风控拦截`);
        }
        if (r.status !== 200) {
          last = `HTTP ${r.status}`;
        } else {
          const text = await r.text();
          try {
            return JSON.parse(text);
          } catch {
            last = "返回内容不是 JSON";
          }
        }
      } catch (e) {
        if (e instanceof RiskControlError) throw e;
        last = `${(e as Error).name}: ${(e as Error).message}`;
      }
      if (i < tries - 1) await sleep(600 * (i + 1) + Math.random() * 400);
    }
    throw new Error(last);
  }

  // ---------------- 策略 1：WBI 投稿列表 ----------------

  private async byWbiArc(mid: string): Promise<VideoInfo | null> {
    await this.ensureWbi();
    const params = this.sign({
      mid,
      ps: 5,
      pn: 1,
      order: "pubdate",
      platform: "web",
      web_location: 1550101,
      order_avoided: "true",
      dm_img_list: "[]",
      dm_img_str: "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
      dm_cover_img_str: "QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3M",
      dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
    });
    const j = await this.getJSON(
      "https://api.bilibili.com/x/space/wbi/arc/search",
      params,
      `https://space.bilibili.com/${mid}/upload/video`
    );
    const code = j?.code;
    if (code !== 0) {
      if ([-352, -799, -412].includes(code))
        throw new RiskControlError(`投稿接口风控(${code})`);
      throw new Error(`投稿接口返回 ${code} ${j?.message}`);
    }
    const vlist = j?.data?.list?.vlist || [];
    if (!vlist.length) return null;
    const v = vlist[0];
    let created = 0;
    try {
      created = parseInt(String(v.created ?? 0), 10) || 0;
    } catch {
      created = 0;
    }
    return {
      bvid: v.bvid || "",
      title: v.title || "",
      pub_ts: created,
      name: "",
      src: "投稿列表",
      duration: parseLen(v.length) || undefined,
    };
  }

  // ---------------- 策略 2：空间动态 ----------------

  private async byDynamic(mid: string): Promise<VideoInfo | null> {
    await this.bootstrap();
    const j = await this.getJSON(
      "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space",
      {
        host_mid: mid,
        timezone_offset: "-480",
        features: "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote",
        web_location: "333.1387",
      },
      `https://space.bilibili.com/${mid}/dynamic`
    );
    const code = j?.code;
    if (code !== 0) {
      if ([-352, -799, -412].includes(code))
        throw new RiskControlError(`动态接口风控(${code})`);
      throw new Error(`动态接口返回 ${code} ${j?.message}`);
    }
    const items = j?.data?.items || [];
    if (!items.length) throw new Error("动态接口返回空列表（可能被软风控）");

    // 挑最新一条视频投稿（跳过置顶，见 pickLatestArchive 注释）
    const info = pickLatestArchive(items);
    if (info) return info;
    throw new Error("动态里没有找到视频投稿");
  }

  // ---------------- 策略 3：RSSHub 备用 ----------------

  /**
   * RSSHub 公共实例（rsshub.app）实测 403 率极高，属于「每次都白打一次」。
   * 这里做熔断：连续失败 RSSHUB_FAIL_LIMIT 次后冷却 1 小时，期间直接跳过，
   * 既省一次外呼，也让失败原因更干净（不再被 `RSSHub HTTP 403` 刷屏）。
   */
  private async byRsshub(mid: string): Promise<VideoInfo> {
    const b = await getRsshubBreaker().catch(() => null);
    if (b && b.until > Date.now()) {
      throw new Error("RSSHub 已熔断（近期连续失败，暂不尝试）");
    }
    try {
      const r = await fetch(`https://rsshub.app/bilibili/user/video/${mid}`, {
        headers: { "User-Agent": UA, Referer: "https://rsshub.app/" },
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS * 2),
      });
      if (r.status !== 200) throw new Error(`RSSHub HTTP ${r.status}`);
      const text = await r.text();
      const m = /<item>([\s\S]*?)<\/item>/.exec(text);
      if (!m) throw new Error("RSSHub 无条目");
      const block = m[1];
      const t = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(block);
      const bv = /(BV[0-9A-Za-z]{10})/.exec(block);
      if (!bv) throw new Error("RSSHub 未找到 BV 号");
      // 成功一次就把失败计数清零，避免偶发失败累积成误熔断
      if (b && b.fails) await setRsshubBreaker({ fails: 0, until: 0 }).catch(() => {});
      return {
        bvid: bv[1],
        title: t ? t[1].trim() : "",
        pub_ts: 0,
        name: "",
        src: "RSSHub",
      };
    } catch (e) {
      const fails = (b?.fails || 0) + 1;
      await setRsshubBreaker({
        fails,
        until: fails >= RSSHUB_FAIL_LIMIT ? Date.now() + RSSHUB_COOLDOWN_MS : 0,
      }).catch(() => {});
      throw e;
    }
  }

  // ---------------- 对外入口 ----------------

  /**
   * 依次尝试多个接口，任何一个拿到数据就返回。
   * prefer 传上次成功的来源名 —— 优先用它，可以少打一半无效请求。
   *
   * ⚠️ 请求量的控制是这里最要紧的事（B站 是按 IP 打分的，突发密集请求必被 -352）：
   *    - **每个接口只打一次**。早期实现命中风控后还会原地重试一次，
   *      等于把请求量翻倍，实测只会让风控更黏；重试交给上层按 10 秒节奏做。
   *    - 命中风控立刻进入冷却期；冷却期内只探测前两个接口（RSSHub 另有熔断），
   *      把整轮的外呼量压到最低。
   */
  async latestVideo(mid: string, prefer = ""): Promise<VideoInfo> {
    const errs: string[] = [];
    const all: Array<[string, () => Promise<VideoInfo | null>]> = [
      ["投稿列表", () => this.byWbiArc(mid)],
      ["空间动态", () => this.byDynamic(mid)],
      ["RSSHub", () => this.byRsshub(mid)],
    ];
    if (prefer) {
      all.sort((a, b) => (a[0] === prefer ? 0 : 1) - (b[0] === prefer ? 0 : 1));
    }
    // 冷却期少试一个接口，进一步降低外呼量
    const cooldown = this.inRiskCooldown();
    const strategies = cooldown ? all.slice(0, 2) : all;

    for (const [label, fn] of strategies) {
      try {
        const info = await fn();
        if (info && info.bvid) return info;
        errs.push(`${label}：没有数据`);
      } catch (e) {
        errs.push(`${label}：${(e as Error).message}`);
        if (e instanceof RiskControlError) this.noteRisk();
      }
      // 命中风控后多停一会儿再换接口，避免形成密集连击
      await sleep(this.inRiskCooldown() ? 900 : 250);
    }
    throw new Error(errs.join("；") || "全部接口失败");
  }

  /** 拿 UP 主名字（拿不到不影响主流程） */
  async fetchName(mid: string): Promise<string> {
    try {
      const j = await this.getJSON(
        "https://api.bilibili.com/x/web-interface/card",
        { mid, photo: "false" },
        `https://space.bilibili.com/${mid}`
      );
      return j?.data?.card?.name || "";
    } catch {
      return "";
    }
  }

  /**
   * 单独解析一个 UP 主的名字（设置页添加链接时实时显示用）。
   * 与 fetchName 的区别：这里会先 bootstrap 一次（补 buvid 等 Cookie），
   * 因为调用方没有像整轮检查那样先跑过 latestVideo。拿不到返回空串。
   */
  async resolveName(mid: string): Promise<string> {
    try {
      await this.bootstrap();
      return await this.fetchName(mid);
    } catch {
      return "";
    }
  }

  /**
   * 取单个视频的标题 / UP 名 / 时长（发布数据手动添加时自动填表用）。
   * 走已初始化的会话（带 buvid / Cookie），比裸请求更抗风控；拿不到返回 null。
   */
  async videoMeta(
    bvid: string
  ): Promise<{ title: string; up: string; duration: number } | null> {
    try {
      await this.bootstrap();
      const j: any = await this.getJSON(
        "https://api.bilibili.com/x/web-interface/view",
        { bvid },
        `https://www.bilibili.com/video/${bvid}`
      );
      if (j?.code !== 0 || !j?.data) return null;
      const d = j.data;
      return {
        title: String(d.title || ""),
        up: String(d.owner?.name || ""),
        duration: parseInt(String(d.duration ?? 0), 10) || 0,
      };
    } catch {
      return null;
    }
  }
}
