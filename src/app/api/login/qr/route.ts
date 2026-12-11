// 扫码登录第 1 步：生成二维码
//
// 桌面版靠常驻 requests.Session 保持会话；Serverless 无状态，
// 所以这里把二维码 key 返回给前端，由前端带着 key 反复调 /api/login/poll。
// 登录成功的 Cookie 会直接出现在 poll 响应的 Set-Cookie 里，不依赖会话。

import QRCode from "qrcode";
import { authorize, unauthorized } from "@/lib/auth";

export const dynamic = "force-dynamic";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  try {
    const r = await fetch(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
      {
        headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/" },
        signal: AbortSignal.timeout(10000),
      }
    );
    const j: any = await r.json();
    const key: string = j?.data?.qrcode_key || "";
    const url: string = j?.data?.url || "";
    if (!key || !url) {
      return Response.json(
        { ok: false, error: `生成二维码失败：${j?.message || j?.code}` },
        { status: 502 }
      );
    }
    const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 240 });
    return Response.json({ ok: true, qrcode_key: key, url, svg });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 500 }
    );
  }
}
