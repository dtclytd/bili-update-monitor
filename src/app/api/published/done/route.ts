// 外部发布软件的「发布完成」回执：
// 软件把发布数据里的视频**全部**发布完后，调这个接口通知网站，发布数据即被清空，
// 面板上正在打开的页面会随之清空选中并提示重新选择视频。
//
// GET / POST 均支持，鉴权同其他接口（?token=面板口令 或 x-dashboard-token 请求头）。
// 面板口令在 Vercel 环境变量 DASHBOARD_TOKEN 里。
//
// 可选地把本次成败条数一并报上来（面板顶部「最近发布」卡片用）：
//   GET  /api/published/done?token=xx&ok=3&fail=0&total=3
//   POST /api/published/done?token=xx   body: {"ok":3,"fail":0,"total":3}
// 不传也能用 —— 本接口只会在「全部成功」时被调用，所以缺省按
// 「成功数 = 清空前待发布列表里的条数、失败数 = 0」推断。

import { authorize, unauthorized } from "@/lib/auth";
import { fmtTs } from "@/lib/config";
import { parsePublishResult, savePublishResult } from "@/lib/publish-result";
import { getPublished, savePublished } from "@/lib/store";

export const dynamic = "force-dynamic";

async function handle(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any = null;
  try {
    body = await req.json();
  } catch {
    /* GET 或没有 body，正常情况 */
  }

  const prev = await getPublished();
  const reported = parsePublishResult(req, body);
  const result = await savePublishResult(
    reported
      ? { ...reported, source: "done" }
      : { ok: prev.count, fail: 0, total: prev.count, source: "done" }
  );

  await savePublished({
    updatedAt: fmtTs(Date.now() / 1000),
    count: 0,
    videos: [],
    done: true,
  });
  return Response.json({ ok: true, cleared: true, previously: prev.count, result });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
