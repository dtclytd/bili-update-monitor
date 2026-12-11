// 读取 / 保存设置
//
// 安全约定：GET 不返回完整 Cookie，只返回是否已配置 + 打码后的样子。
// PUT 时若不带 cookie 字段 → 保持不变；带空串 → 清除。

import { authorize, unauthorized } from "@/lib/auth";
import { expandShortLinks } from "@/lib/bili";
import {
  channelsText,
  mergeCookies,
  parseChannels,
  unparsedChannelLines,
  unparsedUrlLines,
} from "@/lib/config";
import { getSettings, saveSettings } from "@/lib/store";
import { expandYouTubeLinks } from "@/lib/youtube";
import type { Channel, Settings } from "@/lib/types";

export const dynamic = "force-dynamic";

function maskCookie(c: string): string {
  if (!c) return "";
  const parts = c
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts
    .map((p) => {
      const i = p.indexOf("=");
      if (i <= 0) return p;
      const k = p.slice(0, i);
      const v = p.slice(i + 1);
      return `${k}=${v.length > 6 ? v.slice(0, 3) + "***" + v.slice(-2) : "***"}`;
    })
    .join("; ");
}

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const s = await getSettings();
  return Response.json({
    ok: true,
    up_text: s.up_text,
    channels_text: channelsText(s.channels),
    channels: s.channels,
    fail_alert: s.fail_alert,
    interval_hours: s.interval_hours,
    notify_enabled: s.notify_enabled,
    cookie_set: !!s.cookie,
    cookie_masked: maskCookie(s.cookie),
    // AI Key 同样不返回明文，只返回是否已配置 + 打码
    ai_key_set: !!s.ai_key,
    ai_key_masked: s.ai_key ? `${s.ai_key.slice(0, 6)}***${s.ai_key.slice(-4)}` : "",
  });
}

export async function PUT(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const cur = await getSettings();
  const next: Settings = { ...cur };

  // 解析失败的行要出声提示，不能静默丢弃（用户以为在监控，其实没有）
  const warnings: { unparsed_ups: string[]; unparsed_channels: string[] } = {
    unparsed_ups: [],
    unparsed_channels: [],
  };

  if (typeof body.up_text === "string") {
    // 保存时就地展开：b23.tv 短链、YouTube @handle（RSS 只认 UC 频道 ID），
    // 这样状态页的计数、检查逻辑都能直接识别；展开失败的检查时还会再兜一次
    next.up_text = await expandYouTubeLinks(await expandShortLinks(body.up_text));
    warnings.unparsed_ups = unparsedUrlLines(next.up_text);
  }
  if (typeof body.fail_alert === "boolean") next.fail_alert = body.fail_alert;
  if (typeof body.notify_enabled === "boolean") next.notify_enabled = body.notify_enabled;
  if (typeof body.interval_hours === "number" && body.interval_hours > 0) {
    next.interval_hours = body.interval_hours;
  }

  // 通道：支持传数组，或传多行文本
  if (Array.isArray(body.channels)) {
    next.channels = body.channels as Channel[];
  } else if (typeof body.channels_text === "string") {
    next.channels = parseChannels(body.channels_text);
    warnings.unparsed_channels = unparsedChannelLines(body.channels_text);
  }

  // Cookie：只有显式带上这个字段才改动。
  // 空串 = 清除；非空 = 与已有 Cookie 合并（新值覆盖同名键、旧键保留），
  // 这样扫码登录只更新 SESSDATA 等关键字段，不会覆盖手动粘贴的完整 Cookie
  if (typeof body.cookie === "string") {
    const incoming = body.cookie.trim();
    next.cookie = incoming === "" ? "" : mergeCookies(cur.cookie, incoming);
  }

  // AI Key：同样是「带字段才改」。空串 = 清除；非空 = 直接覆盖
  // （它是一整串 token，不存在 Cookie 那种分号合并的语义）
  if (typeof body.ai_key === "string") {
    next.ai_key = body.ai_key.trim();
  }

  await saveSettings(next);
  return Response.json({ ok: true, saved: true, warnings });
}
