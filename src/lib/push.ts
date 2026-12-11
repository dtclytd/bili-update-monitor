// 推送通道：Bark / Server酱 / 企业微信 / 钉钉 / 自定义 Webhook
// 与桌面版 send_push / push_all 行为一致：一个通道失败不影响其它通道。

import { APP_NAME, APP_VER, buildBarkUrl, PUSH_TYPES } from "./config";
import type { Channel } from "./types";

/** 推送请求超时：推送服务偶尔抽风时不能拖住整轮检查 */
const PUSH_TIMEOUT_MS = 10000;

/** 解析响应 JSON；非 JSON 时给出带状态码的可读错误 */
async function parseJson(r: Response, label: string): Promise<any> {
  try {
    return await r.json();
  } catch {
    throw new Error(`${label}: 响应不是 JSON（HTTP ${r.status}）`);
  }
}

/** 发一条推送。成功返回 true，失败抛异常（消息里带上是哪个通道） */
export async function sendPush(
  ch: Channel,
  title: string,
  body: string,
  url = ""
): Promise<boolean> {
  const label = PUSH_TYPES[ch.type] || ch.type;
  const target = (ch.target || "").trim();
  if (!target) throw new Error(`${label}: 推送地址为空`);

  if (ch.type === "bark") {
    const u = buildBarkUrl(target, title, body);
    if (!u)
      throw new Error("推送地址无效：需要形如 https://api.day.app/你的Key 的地址");
    const r = await fetch(u, {
      headers: { "User-Agent": `BiliMonitor/${APP_VER}` },
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const j = await parseJson(r, label);
    if (j?.code !== 200) throw new Error(`推送失败: ${j?.code} ${j?.message}`);
    return true;
  }

  if (ch.type === "serverchan") {
    let key = target;
    const m = /sctapi\.ftqq\.com\/([^./\s]+)/.exec(key);
    if (m) key = m[1];
    key = key.replace(/\/+$/, "");
    if (key.toLowerCase().endsWith(".send")) key = key.slice(0, -5);
    const r = await fetch(`https://sctapi.ftqq.com/${key}.send`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title, desp: body }).toString(),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const j = await parseJson(r, label);
    if (j?.code !== 0 && j?.code !== "0")
      throw new Error(`${label}: ${j?.message || j?.code}`);
    return true;
  }

  if (ch.type === "wecom") {
    const r = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: `${title}\n${body}` } }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const j = await parseJson(r, label);
    if (j?.errcode !== 0) throw new Error(`${label}: ${j?.errmsg}`);
    return true;
  }

  if (ch.type === "dingtalk") {
    const r = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: { title, text: `### ${title}\n\n${body}` },
      }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const j = await parseJson(r, label);
    if (j?.errcode !== 0) throw new Error(`${label}: ${j?.errmsg}`);
    return true;
  }

  if (ch.type === "webhook") {
    const r = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: APP_NAME, title, body, url }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (r.status >= 400) throw new Error(`${label}: HTTP ${r.status}`);
    return true;
  }

  throw new Error(`未知的推送通道类型：${ch.type}`);
}

/** 向所有通道推送，返回 (成功数, [失败说明]) */
export async function pushAll(
  chans: Channel[] | undefined,
  title: string,
  body: string,
  url = ""
): Promise<{ ok: number; errs: string[] }> {
  const list = (chans || []).filter((c) => (c.target || "").trim());
  if (!list.length) return { ok: 0, errs: ["没有配置推送通道"] };
  const settled = await Promise.allSettled(
    list.map((c) => sendPush(c, title, body, url))
  );
  let ok = 0;
  const errs: string[] = [];
  for (const s of settled) {
    if (s.status === "fulfilled") ok++;
    else errs.push(String(s.reason?.message || s.reason));
  }
  return { ok, errs };
}
