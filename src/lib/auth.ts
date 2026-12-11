// 鉴权：保护接口不被随便调用
//
// - CRON_SECRET：Vercel Cron 会自动带 `Authorization: Bearer $CRON_SECRET`
// - DASHBOARD_TOKEN：面板/手动调用用的口令（放在请求头 x-dashboard-token 或 ?token=）
//
// 若两个都没配，则接口开放（仅建议本地开发时如此）。

import { timingSafeEqual } from "crypto";

export interface AuthResult {
  ok: boolean;
  via: "cron" | "token" | "open" | "denied";
  message?: string;
}

/** 常量时间比较，避免通过响应耗时逐字节猜出口令 */
function safeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function authorize(req: Request): AuthResult {
  const cronSecret = process.env.CRON_SECRET || "";
  const dashToken = process.env.DASHBOARD_TOKEN || "";

  const auth = req.headers.get("authorization") || "";
  if (cronSecret && safeEq(auth, `Bearer ${cronSecret}`)) {
    return { ok: true, via: "cron" };
  }

  const url = new URL(req.url);
  const tok =
    req.headers.get("x-dashboard-token") || url.searchParams.get("token") || "";

  if (dashToken) {
    if (tok && safeEq(tok, dashToken)) return { ok: true, via: "token" };
    return { ok: false, via: "denied", message: "口令不正确（缺少或错误的 DASHBOARD_TOKEN）" };
  }

  // 没有配置任何口令：放行，但提醒尽快设置
  return { ok: true, via: "open" };
}

export function unauthorized(res: AuthResult) {
  return Response.json(
    { ok: false, error: res.message || "未授权" },
    { status: 401 }
  );
}
