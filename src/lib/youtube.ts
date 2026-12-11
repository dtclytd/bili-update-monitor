// YouTube 频道监控：@handle 解析 + 官方 RSS feed（无需 API Key）
//
// YouTube 给每个频道提供公开的 RSS：https://www.youtube.com/feeds/videos.xml?channel_id=UCxxxx
// 返回最新 15 条投稿（普通视频/短视频/直播回放都含），更新延迟一般不超过半小时，
// 对「每 5 小时轮询一次」的场景完全够用，且不需要申请 YouTube Data API 密钥。
//
// @handle 只是频道别名，RSS 只认 UC 开头的频道 ID，所以要先解析一次：
// 与 b23.tv 短链同样的套路 —— 保存设置时就地展开，检查时再兜一次底。

import type { VideoInfo } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const REQ_TIMEOUT_MS = 10000;

/**
 * 统一的 YouTube 请求头。
 *
 * ⚠️ 两个关键点（都是 2026-10 从 Vercel 侧实测出来的）：
 *  1. **必须带 `Cookie: CONSENT=YES+cb`**。Google 对来源不明的 IP（机房 IP 就是）
 *     会先返回「Before you continue to YouTube」的 Cookie 同意页 —— 那个页面里
 *     **没有任何频道 ID**，于是 `resolveYouTubeHandle` 永远解析不出 @handle。
 *     带上这个 cookie 后拿到的是正常频道页（1.3MB，含 canonical / externalId）。
 *  2. `Accept` 要声明能接受 feed/xml，跟真实阅读器一致。
 */
const YT_HEADERS: Record<string, string> = {
  "User-Agent": UA,
  Accept: "application/rss+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.7",
  "Accept-Language": "en;q=0.9,zh-CN;q=0.8",
  Cookie: "CONSENT=YES+cb",
};

const PAGE_HEADERS: Record<string, string> = {
  ...YT_HEADERS,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

/** UC 频道 ID → 对应的「上传」播放列表 ID（把前缀 UC 换成 UU） */
const uploadsPlaylistId = (channelId: string) => "UU" + channelId.slice(2);

/** UC 开头、总长 24 位的频道 ID */
const CHANNEL_ID_RE = /UC[0-9A-Za-z_-]{22}/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** RSS 里的基础 XML 实体解码（标题里常见 &amp; 等） */
function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 取第一个 <tag>...</tag> 的内容（tag 只来自本模块内的固定字面量） */
function firstTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXmlEntities(m[1].trim()) : "";
}

/**
 * 把 @handle 频道页解析成频道 ID（返回 https://www.youtube.com/channel/UCxxx，失败返回空串）。
 * channel/UCxxx 形式的链接不需要网络，直接返回。
 */
export async function resolveYouTubeHandle(url: string, timeoutMs = REQ_TIMEOUT_MS): Promise<string> {
  const s = (url || "").trim();
  const direct = s.match(/youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/);
  if (direct) return `https://www.youtube.com/channel/${direct[1]}`;
  if (!s.match(/\/@[A-Za-z0-9._-]+/)) return "";

  try {
    const r = await fetch(s, {
      headers: PAGE_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return "";
    const html = await r.text();
    // 频道页里能找到 ID 的位置：canonical 链接 / externalId 字段 / 任意 channel 链接
    const m =
      html.match(/<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})"/) ||
      html.match(/"externalId":"(UC[0-9A-Za-z_-]{22})"/) ||
      html.match(/youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/);
    return m ? `https://www.youtube.com/channel/${m[1]}` : "";
  } catch {
    return "";
  }
}

/** 把文本里的 @handle 频道链接就地展开成 channel/UCxxx 链接；展开失败的原样保留 */
export async function expandYouTubeLinks(text: string): Promise<string> {
  const src = text || "";
  const urls = Array.from(
    new Set(
      src.match(/https?:\/\/(?:[a-z0-9-]+\.)*youtube\.com\/@[A-Za-z0-9._-]+(?:\/[^\s]*)?/g) || []
    )
  );
  if (!urls.length) return src;
  const pairs = await Promise.all(
    urls.map(async (u) => [u, await resolveYouTubeHandle(u)] as const)
  );
  let out = src;
  for (const [u, target] of pairs) {
    if (target) out = out.split(u).join(target);
  }
  return out;
}

/** 从链接/文本里解析 YouTube 视频 ID（watch?v= / youtu.be / shorts / embed / 纯 ID）；解析不出返回 "" */
export function parseYouTubeVideoId(text: string): string {
  const s = String(text || "");
  const m =
    s.match(
      /(?:youtube\.com\/(?:watch\?[^\s]*?\bv=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
    ) || s.match(/^([A-Za-z0-9_-]{11})$/);
  return m ? m[1] : "";
}

/**
 * 取单条 YouTube 视频的标题/频道名（走公开的 oEmbed 接口，**无需 API Key**）。
 * oEmbed 不返回时长，duration 恒为 0。失败返回 null。
 */
export async function fetchYouTubeVideoMeta(
  id: string
): Promise<{ title: string; up: string; duration: number } | null> {
  try {
    const target = `https://www.youtube.com/watch?v=${id}`;
    const r = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`,
      {
        headers: YT_HEADERS,
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      }
    );
    if (!r.ok) return null;
    const j: any = await r.json();
    return {
      title: String(j?.title || ""),
      up: String(j?.author_name || ""),
      duration: 0,
    };
  } catch {
    return null;
  }
}

/**
 * 解析频道 RSS，返回最新一条投稿。
 * feed 结构：多个 <entry>，每个含 <yt:videoId> / <title> / <published> / <author><name>
 */
export function parseYouTubeFeed(xml: string): VideoInfo | null {
  const entry = (xml || "").match(/<entry>[\s\S]*?<\/entry>/);
  if (!entry) return null;
  const block = entry[0];
  const videoId = firstTag(block, "yt:videoId");
  if (!videoId) return null;
  const title = firstTag(block, "title");
  let pub = 0;
  const published = firstTag(block, "published");
  if (published) {
    const t = Date.parse(published);
    if (Number.isFinite(t)) pub = Math.floor(t / 1000);
  }
  // feed 顶层和 entry 内都有 <author><name>，取第一个能拿到的
  const name = firstTag(block, "name") || firstTag(xml, "name");
  return {
    bvid: videoId,
    title,
    pub_ts: pub,
    name,
    src: "YouTube",
    url: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/**
 * 把「频道 ID（UC 开头）或 @handle」统一解析成频道 ID（UC 开头）。
 * 传 handle 时会多一次页面请求；解析不出抛异常。
 */
async function toChannelId(id: string): Promise<string> {
  const raw = (id || "").trim();
  if (!raw) throw new Error("YouTube 频道 ID 为空");
  if (raw.startsWith("UC") && CHANNEL_ID_RE.test(raw)) return raw;
  const resolved = await resolveYouTubeHandle(`https://www.youtube.com/${raw}`);
  if (!resolved)
    throw new Error(`无法把 ${raw} 解析成频道 ID（YouTube 页面拿不到，稍后会自动重试）`);
  const channelId = resolved.split("/").pop() || "";
  if (!CHANNEL_ID_RE.test(channelId)) throw new Error(`YouTube 频道 ID 无效：${channelId}`);
  return channelId;
}

/**
 * 拉一次官方 feed（query 形如 `channel_id=UCxxx` 或 `playlist_id=UUxxx`）。
 * 非 200 抛错，错误信息里带上状态码方便排查。
 */
async function fetchFeed(query: string, timeoutMs = REQ_TIMEOUT_MS): Promise<string> {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?${query}`, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/** 从频道页 HTML 里取频道名（og:title / channelMetadataRenderer 都行） */
function channelNameFromPage(html: string): string {
  const og = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
  const meta = /"channelMetadataRenderer":\{"title":"([^"]*)"/.exec(html)?.[1];
  return decodeXmlEntities((og || meta || "").trim());
}

/**
 * 兜底通道：直接抓频道页 `/videos`，取视频列表里的第一条。
 *
 * 为什么要它：官方 feed（`feeds/videos.xml`）是 Google 的另一个后端，
 * **实测会整段整段地抽风** —— 同一个频道连着几小时全是 404（中间还夹过一次 HTTP 500），
 * 过一阵又自己好了。所以除了 feed 的两条 URL 形态，再留一条完全独立的页面通道：
 * 频道页 HTML 里 `richGridRenderer` 之后出现的**第一个** videoId 就是最新视频。
 * 标题用 oEmbed 取（页面里的标题 JSON 结构不稳定）。
 * 页面拿不到发布时间，`pub_ts` 记 0 —— 状态机是按 bvid 判断新旧的，不影响识别。
 */
async function byChannelPage(channelId: string): Promise<VideoInfo> {
  const r = await fetch(`https://www.youtube.com/channel/${channelId}/videos`, {
    headers: PAGE_HEADERS,
    redirect: "follow",
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS * 2),
  });
  if (!r.ok) throw new Error(`频道页 HTTP ${r.status}`);
  const html = await r.text();

  // 只看「视频网格」之后的内容：更靠前的 videoId 可能属于页头/队列等无关区块
  const grid = html.indexOf("richGridRenderer");
  const scope = grid >= 0 ? html.slice(grid) : html;
  const m = scope.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
  if (!m) throw new Error("频道页里没找到视频");

  const videoId = m[1];
  const name = channelNameFromPage(html);
  const meta = await fetchYouTubeVideoMeta(videoId);
  return {
    bvid: videoId,
    title: meta?.title || "",
    pub_ts: 0,
    name: name || meta?.up || "",
    src: "YouTube 页面",
    url: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/**
 * 单独解析一个频道的名字（设置页添加链接时实时显示用）。
 * 依次试：feed(channel_id) → feed(playlist_id) → 频道页 og:title。
 * 解析不出（频道不存在、网络失败）返回空串，由调用方决定重试。
 */
export async function fetchYouTubeName(id: string): Promise<string> {
  try {
    const channelId = await toChannelId(id);
    for (const q of [
      `channel_id=${encodeURIComponent(channelId)}`,
      `playlist_id=${encodeURIComponent(uploadsPlaylistId(channelId))}`,
    ]) {
      try {
        const n = firstTag(await fetchFeed(q), "name");
        if (n) return n;
      } catch {
        /* 换下一个通道 */
      }
    }
    const r = await fetch(`https://www.youtube.com/channel/${channelId}/videos`, {
      headers: PAGE_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(REQ_TIMEOUT_MS * 2),
    });
    return r.ok ? channelNameFromPage(await r.text()) : "";
  } catch {
    return "";
  }
}

/**
 * 拉取一个频道的最新投稿。
 * @param id 频道 ID（UC 开头）或 @handle；传 handle 时会先解析成频道 ID（多一次页面请求）
 *
 * 三条通道依次降级（都是为了绕开 feed 抽风）：
 *   ① feed(channel_id) —— 正常路径
 *   ② feed(playlist_id=UU…) —— 同一份 feed 的另一种形态，URL 不同、走的后端/缓存也不同
 *   ③ 频道页 `/videos` 取列表第一条（见 byChannelPage）
 */
export async function latestYouTubeVideo(id: string): Promise<VideoInfo> {
  const channelId = await toChannelId(id);
  const errs: string[] = [];

  // ① 官方 feed（channel_id），网络抖动时重试一次
  for (let i = 0; i < 2; i++) {
    try {
      const info = parseYouTubeFeed(await fetchFeed(`channel_id=${encodeURIComponent(channelId)}`));
      if (info) return info;
      errs.push("feed(channel_id)：无条目");
      break;
    } catch (e) {
      const msg = String((e as Error)?.message || e);
      if (i === 0) {
        await sleep(1500); // 抖动重试一次
        continue;
      }
      errs.push(`feed(channel_id)：${msg}`);
    }
  }

  // ② 上传播放列表形态（UC→UU）
  try {
    const info = parseYouTubeFeed(
      await fetchFeed(`playlist_id=${encodeURIComponent(uploadsPlaylistId(channelId))}`)
    );
    if (info) return info;
    errs.push("feed(playlist_id)：无条目");
  } catch (e) {
    errs.push(`feed(playlist_id)：${String((e as Error)?.message || e)}`);
  }

  // ③ 频道页兜底
  try {
    return await byChannelPage(channelId);
  } catch (e) {
    errs.push(`频道页：${String((e as Error)?.message || e)}`);
  }

  throw new Error(`YouTube 抓取失败（${errs.join("；")}）`);
}
