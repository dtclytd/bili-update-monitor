// 「发布」的视频数据 JSON：
// GET  公开读取（不鉴权）—— 供「发布数据」页展示原始 JSON，也可直接作为外链使用。
//      内容只有公开视频的标题/链接/UP 名，不含 Cookie 等任何私密信息。
// POST 面板点「发布」时写入（需口令），每次整份覆盖为最新选中的那批视频。

import { authorize, unauthorized } from "@/lib/auth";
import { fmtTs } from "@/lib/config";
import { getPublished, savePublished } from "@/lib/store";
import type { PublishedVideo } from "@/lib/types";

export const dynamic = "force-dynamic";

const MAX_VIDEOS = 200;
const str = (v: unknown, max: number) => String(v ?? "").slice(0, max).trim();

export async function GET() {
  const data = await getPublished();
  return new Response(JSON.stringify(data), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const raw = Array.isArray(body?.videos) ? body.videos : [];
  const videos: PublishedVideo[] = raw.slice(0, MAX_VIDEOS).map((v: any) => ({
    time: str(v?.time, 32),
    up: str(v?.up, 64),
    title: str(v?.title, 200),
    url: str(v?.url, 500),
    duration: Math.max(0, Math.min(86400, Number(v?.duration) || 0)),
  }));

  const data = {
    updatedAt: fmtTs(Date.now() / 1000),
    count: videos.length,
    videos,
  };
  await savePublished(data);
  return Response.json({ ok: true, data });
}
