// 运行日志：查看 / 清空

import { authorize, unauthorized } from "@/lib/auth";
import { clearLogs, getLogs } from "@/lib/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const items = await getLogs();
  return Response.json({ ok: true, items });
}

export async function DELETE(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  await clearLogs();
  return Response.json({ ok: true, cleared: true });
}
