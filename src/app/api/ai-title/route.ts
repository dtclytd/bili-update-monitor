// 「AI标题」：给一个视频标题，返回 N 条改写后的新标题
//
// POST /api/ai-title   body: { title: string, count?: number }
//   → { ok: true, titles: string[], count: number }
//
// KEY 从设置里读（settings.ai_key），面板「设置」页可改。
// 鉴权同其他面板接口（?token= / x-dashboard-token / Bearer CRON_SECRET）。

import { generateTitles, TITLE_COUNT } from "@/lib/ai-title";
import { authorize, unauthorized } from "@/lib/auth";
import { getSettings } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const title = String(body?.title ?? "").trim().slice(0, 300);
  if (!title) {
    return Response.json({ ok: false, error: "缺少原标题（title）" }, { status: 400 });
  }

  const settings = await getSettings();
  const apiKey = (settings.ai_key || "").trim();
  if (!apiKey) {
    return Response.json(
      { ok: false, error: "还没有配置 AI Key —— 请到「设置」页填写后重试" },
      { status: 400 }
    );
  }

  const count = Math.max(1, Math.min(TITLE_COUNT, Number(body?.count) || TITLE_COUNT));

  try {
    const { titles } = await generateTitles({ apiKey, title, count });
    return Response.json({ ok: true, titles, count: titles.length });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 502 }
    );
  }
}
