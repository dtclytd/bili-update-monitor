// 手动触发一次检查（面板上的「立即检查」按钮）
// 返回带完整快照，方便前端立刻刷新列表

import { authorize, unauthorized } from "@/lib/auth";
import { performCheck } from "@/lib/flow";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  try {
    const summary = await performCheck("manual");
    return Response.json(summary);
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 500 }
    );
  }
}
