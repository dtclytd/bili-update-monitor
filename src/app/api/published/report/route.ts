// 外部发布软件的「本次发布结果」上报（**含失败的情况**）：
// 只记录成败条数供面板顶部「最近发布」卡片展示，**不清空**待发布列表。
//
// 为什么需要它：`/api/published/done` 只在「全部成功」时才被调用
// （有失败时发布程序会保留列表以便下次补发），所以失败条数得靠这个接口报上来。
//
// GET / POST 均支持，鉴权同其他接口（?token=面板口令 或 x-dashboard-token 请求头）。
//   GET  /api/published/report?token=xx&ok=3&fail=1&total=4&note=xxx
//   POST /api/published/report?token=xx   body: {"ok":3,"fail":1,"total":4}
//
// 参数名兼容：成功 ok/success/okCount，失败 fail/failed/failCount，总数 total/count。

import { authorize, unauthorized } from "@/lib/auth";
import { parsePublishResult, savePublishResult } from "@/lib/publish-result";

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

  const reported = parsePublishResult(req, body);
  if (!reported) {
    return Response.json(
      { ok: false, error: "至少要带一个 ok（成功条数）或 fail（失败条数）参数" },
      { status: 400 }
    );
  }

  const result = await savePublishResult({ ...reported, source: "report" });
  return Response.json({ ok: true, result });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
