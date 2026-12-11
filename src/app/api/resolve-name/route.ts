// 实时解析频道名称（设置页添加/展示监控对象时用）
//
// 传入 [{ mid, platform }]（也兼容单个 { mid, platform }），返回 { names: { mid: 名称 } }。
// 命中 Redis 名称缓存直接返回；未命中才真正抓取（B站卡片接口 / YouTube RSS），
// 抓到的写回缓存。抓不到就不写缓存（返回里也没有该 mid），前端继续显示 ID，下次自动重试。

import { authorize, unauthorized } from "@/lib/auth";
import { BiliClient } from "@/lib/bili";
import { getNameCache, getSettings, setNameCacheBulk } from "@/lib/store";
import { fetchYouTubeName } from "@/lib/youtube";
import type { Platform } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 单次最多解析多少个，避免一次打太多外呼把函数拖满 */
const MAX_ENTRIES = 30;

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const rawList: any[] = Array.isArray(body?.entries)
    ? body.entries
    : body?.mid
      ? [{ mid: body.mid, platform: body.platform }]
      : [];

  const entries: { mid: string; platform: Platform }[] = [];
  const seen = new Set<string>();
  for (const e of rawList) {
    const mid = String(e?.mid || "").trim();
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    entries.push({
      mid,
      platform: e?.platform === "youtube" ? "youtube" : "bilibili",
    });
    if (entries.length >= MAX_ENTRIES) break;
  }

  const cache = await getNameCache();
  const names: Record<string, string> = {};
  const pending: { mid: string; platform: Platform }[] = [];
  for (const e of entries) {
    if (cache[e.mid]) names[e.mid] = cache[e.mid];
    else pending.push(e);
  }

  if (pending.length) {
    const settings = await getSettings();
    const client = new BiliClient(settings.cookie);
    const fresh: [string, string][] = [];
    // 一个抓不到不影响其它；并发跑，单条失败只是没有该 mid
    await Promise.allSettled(
      pending.map(async (e) => {
        const name =
          e.platform === "youtube"
            ? await fetchYouTubeName(e.mid)
            : await client.resolveName(e.mid);
        if (name) {
          names[e.mid] = name;
          fresh.push([e.mid, name]);
        }
      })
    );
    if (fresh.length) await setNameCacheBulk(fresh);
  }

  return Response.json({ ok: true, names });
}
