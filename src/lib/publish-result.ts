// 「最近一次发布结果」的入参解析与写入。
//
// 两个入口共用这套逻辑：
//   - /api/published/done   —— 外部程序全部发布成功后调用（顺带清空待发布列表）
//   - /api/published/report —— 有失败时调用（**不清空**列表，列表要保留以便补发）
//
// 参数名做了兼容，GET query 和 POST JSON body 都支持：
//   成功 ok / success / okCount / ok_count
//   失败 fail / failed / failCount / fail_count
//   总数 total / count
//   备注 note

import { getPublishResult, setPublishResult } from "./store";
import type { PublishResult } from "./types";

export { getPublishResult };

/** 从 query 或 JSON body 里读一个非负整数；读不到返回 null */
function readNum(q: URLSearchParams, body: any, keys: string[]): number | null {
  for (const k of keys) {
    const raw = q.get(k) ?? (body ? body[k] : undefined);
    if (raw === null || raw === undefined || raw === "") continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return null;
}

/**
 * 解析外部程序回传的发布结果。
 * **至少要有一个「成功」或「失败」字段**才算有效上报，否则返回 null
 * （调用方据此决定是「有上报」还是「按旧行为推断」）。
 */
export function parsePublishResult(
  req: Request,
  body: any
): { ok: number; fail: number; total: number; note?: string } | null {
  const q = new URL(req.url).searchParams;
  const ok = readNum(q, body, ["ok", "success", "okCount", "ok_count"]);
  const fail = readNum(q, body, ["fail", "failed", "failCount", "fail_count"]);
  if (ok === null && fail === null) return null;

  const okN = ok ?? 0;
  const failN = fail ?? 0;
  const total = readNum(q, body, ["total", "count"]) ?? okN + failN;
  const note = String(q.get("note") ?? (body ? body.note : "") ?? "")
    .slice(0, 200)
    .trim();

  return { ok: okN, fail: failN, total, note: note || undefined };
}

/** 记录一次发布结果（只保留最新一条） */
export async function savePublishResult(
  r: Omit<PublishResult, "at"> & { at?: number }
): Promise<PublishResult> {
  const full: PublishResult = {
    at: r.at ?? Math.floor(Date.now() / 1000),
    ok: r.ok,
    fail: r.fail,
    total: r.total,
    source: r.source,
    note: r.note,
  };
  await setPublishResult(full);
  return full;
}
