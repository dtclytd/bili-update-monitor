// 单独检查一个 UP 主/频道（监控列表里的「检查」按钮、设置页新增链接后立即检查）
//
// 入参二选一：
//   { mid, platform }  —— 已知标识时用（监控列表的「检查」按钮）
//   { link }           —— 直接给原始链接（含 b23.tv 短链 / YouTube @handle），服务端负责展开解析
// 可选 { fresh: true }  —— 「新增频道」时用：先清掉该频道的旧状态（保留 seen），
//                          强制重新记录一次「当前最新视频」到更新记录里。
//                          兜住「以前监控过、状态还在」的情况，否则这次会判为「无变化」而不记录。
//
// 与整轮检查共用同一把锁：整轮在跑时这里拒绝，单独检查时整轮也进不来，
// 避免同一 UP 被两条路径同时检查而重复推送。
// 只更新该 UP 的状态行和整张快照中的对应行，不动 runtime 统计
// （last_run / fail_streak 是「整轮」的指标，单查不应干扰定时器失效告警）。

import { authorize, unauthorized } from "@/lib/auth";
import { expandShortLinks } from "@/lib/bili";
import { fmtClock, parseUpLines } from "@/lib/config";
import { checkSingleUp } from "@/lib/monitor";
import { expandYouTubeLinks } from "@/lib/youtube";
import {
  acquireLock,
  appendLogs,
  getSettings,
  getSnapshot,
  getState,
  pushHistory,
  releaseLock,
  saveSnapshot,
  saveState,
} from "@/lib/store";
import type { LogItem, Platform } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any;
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  let mid = String(body?.mid || "");
  let platform: Platform = body?.platform === "youtube" ? "youtube" : "bilibili";
  // 也支持直接传原始链接：与整轮检查同样的就地展开（b23.tv 短链、YouTube @handle）
  if (!mid && typeof body?.link === "string" && body.link.trim()) {
    let text = await expandShortLinks(body.link.trim());
    text = await expandYouTubeLinks(text);
    const e = parseUpLines(text)[0];
    if (e) {
      mid = e.mid;
      platform = e.platform;
    }
  }
  if (!mid) {
    return Response.json(
      { ok: false, error: "无法从链接解析出频道，请检查链接是否正确" },
      { status: 400 }
    );
  }
  // 新增频道：本次只建基线（见文件头注释）
  const fresh = body?.fresh === true;

  const lock = await acquireLock(180);
  if (!lock) {
    return Response.json({
      ok: false,
      busy: true,
      message: "另一次检查正在进行中，请等它跑完再试",
    });
  }

  const started = Date.now();
  try {
    const settings = await getSettings();
    // 与 runCheck 相同的就地展开兜底（保存时一般已展开过）
    let upText = await expandShortLinks(settings.up_text);
    upText = await expandYouTubeLinks(upText);
    const entry = parseUpLines(upText).find(
      (u) => u.mid === mid && u.platform === platform
    );
    if (!entry) {
      return Response.json(
        { ok: false, error: "该 UP 主不在监控列表里（可能刚被移除），请刷新页面" },
        { status: 404 }
      );
    }

    const state = await getState();
    // fresh：新增频道时清掉该频道的「当前视频指针」，强制这次重新记录当前最新视频。
    // （全新频道本来就没有状态；这里主要兜住「曾经监控过、状态还留着」的情况，
    //   否则这次会判为「无变化」，用户看不到它出现在更新记录里。）
    // 注意：只清 bvid / title / pub_ts，**保留 seen**——seen 是「已见过」去重表，
    //       清掉的话以后 UP 删稿回退会再次误报。
    const resetLogs: LogItem[] = [];
    if (fresh && state[mid]?.bvid) {
      state[mid] = {
        ...state[mid],
        bvid: "",
        title: "",
        pub_ts: 0,
        seen: Array.isArray(state[mid].seen) ? state[mid].seen : [],
      };
      resetLogs.push({
        ts: fmtClock(Date.now() / 1000),
        level: "info",
        text: `· ${entry.alias || state[mid].name || mid} 重新添加，将重新记录当前最新视频`,
      });
    }
    const newState = { ...state };
    const r = await checkSingleUp(settings, newState, entry);

    const logs = [
      {
        ts: fmtClock(Date.now() / 1000),
        level: "info" as const,
        text: `单独检查 ${r.row.name}（触发：手动）`,
      },
      ...resetLogs,
      ...r.logs,
    ];

    // 快照是整张列表：只替换这一行，其余行保持各自的检查时间与状态
    const snap = await getSnapshot();
    const idx = snap.findIndex((x) => x.mid === mid);
    if (idx >= 0) snap[idx] = r.row;
    else snap.push(r.row);

    await saveState(newState);
    await saveSnapshot(snap);
    await appendLogs(logs);
    if (r.history.length) await pushHistory(r.history);

    return Response.json({
      ok: true,
      outcome: r.outcome,
      name: r.row.name,
      title: r.row.title,
      message: r.message,
      newVideos: r.history.length,
      elapsedMs: Date.now() - started,
    });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e as Error)?.message || e) },
      { status: 500 }
    );
  } finally {
    await releaseLock(lock);
  }
}
