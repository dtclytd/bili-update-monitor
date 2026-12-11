// 「发布数据」页手动添加一条视频链接（排队等待外部发布程序发布）。
//
// 入参：{ url, title? }
//   url   支持 B站（BV 号 / bilibili.com 视频链接 / b23.tv 短链 / av 链接）
//         与 YouTube（watch?v= / youtu.be / shorts / 纯视频 ID）
//   title 可选；留空则自动抓取（B站用官方 view 接口，YouTube 用公开 oEmbed 接口）
//
// 鉴权：同其它接口（`?token=` 或 `x-dashboard-token`）。
// 同一条视频（按视频 ID 判重）已存在时不会重复添加，返回 { ok:true, added:0, duplicate:true }。

import { authorize, unauthorized } from "@/lib/auth";
import { BiliClient, fetchBiliVideoMeta, resolveBiliVideoId } from "@/lib/bili";
import { fmtTs } from "@/lib/config";
import { getPublished, getSettings, savePublished } from "@/lib/store";
import { fetchYouTubeVideoMeta, parseYouTubeVideoId } from "@/lib/youtube";
import type { PublishedVideo } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_VIDEOS = 200;
const str = (v: unknown, max: number) => String(v ?? "").slice(0, max).trim();

/** 取一条发布数据的「视频 ID」用于判重（B站 BV 号 / YouTube 视频 ID） */
function videoKeyOf(v: PublishedVideo): string {
  const url = String(v.url || "");
  const bv = url.match(/BV[0-9A-Za-z]{10}/);
  if (bv) return bv[0];
  const yt = url.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  return yt ? yt[1] : url;
}

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const input = str(body?.url ?? body?.link, 500);
  if (!input) {
    return Response.json({ ok: false, error: "请填写视频链接" }, { status: 400 });
  }
  const manualTitle = str(body?.title, 200);

  // 1) 解析成规范的视频链接 + 视频 ID
  let videoId = "";
  let url = "";
  let meta: { title: string; up: string; duration: number } | null = null;

  const bvid = await resolveBiliVideoId(input);
  if (bvid) {
    videoId = bvid;
    url = `https://www.bilibili.com/video/${bvid}`;
    // 优先用带 buvid / Cookie 的会话去取（机房 IP 裸连 B站 很容易被风控），失败再退回裸请求
    const settings = await getSettings();
    meta =
      (await new BiliClient(settings.cookie).videoMeta(bvid)) ||
      (await fetchBiliVideoMeta(bvid));
  } else {
    const ytid = parseYouTubeVideoId(input);
    if (ytid) {
      videoId = ytid;
      url = `https://www.youtube.com/watch?v=${ytid}`;
      meta = await fetchYouTubeVideoMeta(ytid);
    }
  }

  if (!videoId) {
    return Response.json(
      {
        ok: false,
        error: "无法识别这个链接（支持 B站视频链接 / BV 号 / b23.tv 短链 / YouTube 链接）",
      },
      { status: 400 }
    );
  }

  // 2) 判重：同一条视频不重复添加
  const data = await getPublished();
  if (data.videos.some((v) => videoKeyOf(v) === videoId)) {
    return Response.json({ ok: true, added: 0, duplicate: true, data });
  }

  // 3) 追加到列表末尾
  const title = manualTitle || meta?.title || "";
  const video: PublishedVideo = {
    time: fmtTs(Math.floor(Date.now() / 1000)),
    up: meta?.up || "",
    title,
    url,
    duration: meta?.duration || 0,
  };
  const videos = [...data.videos, video].slice(-MAX_VIDEOS);
  const next = {
    updatedAt: fmtTs(Math.floor(Date.now() / 1000)),
    count: videos.length,
    videos,
  };
  await savePublished(next);

  return Response.json({
    ok: true,
    added: 1,
    video,
    data: next,
    metaFetched: !!meta,
    titleFetched: !manualTitle && !!meta?.title,
  });
}
