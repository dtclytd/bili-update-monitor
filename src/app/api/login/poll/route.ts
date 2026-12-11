// 扫码登录第 2 步：轮询扫码状态
//
// 注意：顶层 code=0 只表示「接口调用成功」，真正的登录状态在 data.code：
//   0     = 登录成功
//   86101 = 未扫码
//   86090 = 已扫码待确认
//   86038 = 二维码已过期
// 登录成功时，Cookie 直接出现在本次响应的 Set-Cookie 里，我们把它拼成一行返回。

import { authorize, unauthorized } from "@/lib/auth";

export const dynamic = "force-dynamic";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const WANT = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid"];

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  const key = new URL(req.url).searchParams.get("key") || "";
  if (!key) {
    return Response.json({ ok: false, error: "缺少 key" }, { status: 400 });
  }

  try {
    const r = await fetch(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=" +
        encodeURIComponent(key),
      {
        headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/" },
        signal: AbortSignal.timeout(10000),
      }
    );
    const j: any = await r.json();
    const data = j?.data || {};
    const code: number = data.code ?? -1;

    let cookie = "";
    if (code === 0) {
      let list: string[] = [];
      const h = r.headers as any;
      if (typeof h.getSetCookie === "function") list = h.getSetCookie();
      else {
        const sc = r.headers.get("set-cookie");
        if (sc) list = [sc];
      }
      const map: Record<string, string> = {};
      for (const line of list) {
        const first = line.split(";")[0];
        const i = first.indexOf("=");
        if (i > 0) map[first.slice(0, i).trim()] = first.slice(i + 1).trim();
      }
      cookie = WANT.filter((k) => map[k])
        .map((k) => `${k}=${map[k]}`)
        .join("; ");
      // 防御：登录成功却解析不到 Cookie 时绝不能把空串交给前端保存
      // （那会把已存的完整 Cookie 清掉）。让前端提示重试或手动粘贴。
      if (!cookie) {
        return Response.json({
          ok: false,
          code,
          message: "登录成功但未能从响应中读取到 Cookie，请重试一次或手动粘贴 Cookie",
        });
      }
    }

    return Response.json({
      ok: true,
      code,
      message: data.message || "",
      cookie,
    });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 500 }
    );
  }
}
