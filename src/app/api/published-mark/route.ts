// 「已发布」标记：外部发布程序（头条号工具）**发布成功后**调这里，把视频 ID 记下来，
// 网页面板的「更新记录」就会在对应行标题前显示【已发布】。
//
// 鉴权：`?token=$DASHBOARD_TOKEN` 或请求头 `x-dashboard-token`（与其它接口一致）。
//
// 视频 ID 就是「更新记录」里的 `bvid` 字段：B站是 BV 号（如 BV1ZuYP6tEQx），YouTube 是视频 ID。
//
// 打标记（推荐 POST；也支持 GET，方便脚本一行搞定）：
//   POST   /api/published-mark          { "bvid": "BV1xx" }
//   POST   /api/published-mark          { "bvids": ["BV1xx", "BV2xx"] }
//   GET    /api/published-mark?token=xxx&bvid=BV1xx
//   GET    /api/published-mark?token=xxx&ids=BV1xx,BV2xx
//   → { ok: true, marked: 1, added: 1, total: 12 }
//
// 查询全部标记：
//   GET    /api/published-mark?token=xxx
//   → { ok: true, count, ids: [...], marks: { "BV1xx": "10-09 16:40" } }
//
// 取消标记（要重发某条时用）：
//   DELETE /api/published-mark          { "bvid": "BV1xx" } / { "bvids": [...] }
//   → { ok: true, removed: 1 }

import { authorize, unauthorized } from "@/lib/auth";
import {
  addPublishedMarks,
  getPublishedMarks,
  removePublishedMarks,
} from "@/lib/store";

export const dynamic = "force-dynamic";

/** 从请求体 / 查询串里收集要操作的视频 ID（兼容多种字段名与逗号分隔写法） */
function collectIds(body: any, url: URL): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const s = String(v ?? "").trim();
    if (s) out.push(s);
  };
  for (const k of ["bvid", "id", "videoId"]) push(body?.[k]);
  for (const k of ["bvids", "ids"]) {
    const arr = body?.[k];
    if (Array.isArray(arr)) arr.forEach(push);
    else if (typeof arr === "string") arr.split(",").forEach(push);
  }
  // 查询串（GET 调用用）
  for (const k of ["bvid", "id", "videoId"]) push(url.searchParams.get(k));
  for (const k of ["bvids", "ids"]) {
    const q = url.searchParams.get(k);
    if (q) q.split(",").forEach(push);
  }
  return Array.from(new Set(out));
}

async function readBody(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const url = new URL(req.url);
  const ids = collectIds(null, url);
  // 带了 ID 就当作「打标记」（方便发布程序用一行 GET 调用）
  if (ids.length) {
    const r = await addPublishedMarks(ids);
    return Response.json({ ok: true, marked: ids.length, ...r });
  }
  const marks = await getPublishedMarks();
  return Response.json({
    ok: true,
    count: Object.keys(marks).length,
    ids: Object.keys(marks),
    marks,
  });
}

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const ids = collectIds(await readBody(req), new URL(req.url));
  if (!ids.length) {
    return Response.json(
      { ok: false, error: "缺少视频 ID（bvid / bvids / id / ids）" },
      { status: 400 }
    );
  }
  const r = await addPublishedMarks(ids);
  return Response.json({ ok: true, marked: ids.length, ...r });
}

export async function DELETE(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const ids = collectIds(await readBody(req), new URL(req.url));
  if (!ids.length) {
    return Response.json(
      { ok: false, error: "缺少视频 ID（bvid / bvids / id / ids）" },
      { status: 400 }
    );
  }
  const removed = await removePublishedMarks(ids);
  return Response.json({ ok: true, removed });
}
