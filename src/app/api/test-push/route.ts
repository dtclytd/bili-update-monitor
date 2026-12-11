// 测试推送：用当前配置的所有通道发一条测试消息

import { authorize, unauthorized } from "@/lib/auth";
import { APP_NAME } from "@/lib/config";
import { pushAll } from "@/lib/push";
import { getSettings } from "@/lib/store";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  const settings = await getSettings();
  const title = `${APP_NAME} 测试推送`;
  const body =
    "如果你收到这条消息，说明推送通道配置正确。\n" +
    `时间：${new Date().toISOString()}`;

  try {
    const { ok, errs } = await pushAll(settings.channels, title, body);
    return Response.json({ ok: true, sent: ok, errors: errs });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 500 }
    );
  }
}
