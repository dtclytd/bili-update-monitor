// 一次完整检查的编排：加锁 → 读取 → 跑一轮 → 落盘 → 告警
// cron 路由和「手动检查」路由共用这里，避免逻辑分叉。

import { fmtClock } from "./config";
import { maybeAlert, runCheck } from "./monitor";
import {
  acquireLock,
  appendLogs,
  getRuntime,
  getSettings,
  getSnapshot,
  getState,
  pushHistory,
  releaseLock,
  saveRuntime,
  saveSnapshot,
  saveState,
  storageMode,
} from "./store";
import type {
  HistoryItem,
  LogItem,
  RoundResult,
  SnapshotRow,
  UpStates,
} from "./types";

export interface CheckSummary {
  ok: boolean;
  busy?: boolean;
  trigger: string;
  total: number;
  succeeded: number;
  failed: number;
  newVideos: number;
  allFailed: boolean;
  failStreak: number;
  elapsedMs: number;
  storage: string;
  message?: string;
  snapshot?: RoundResult["snapshot"];
}

export async function performCheck(trigger: string): Promise<CheckSummary> {
  const lock = await acquireLock(900);
  if (!lock) {
    return {
      ok: false,
      busy: true,
      trigger,
      total: 0,
      succeeded: 0,
      failed: 0,
      newVideos: 0,
      allFailed: false,
      failStreak: 0,
      elapsedMs: 0,
      storage: storageMode(),
      message: "另一次检查正在进行中，本次跳过（避免重复推送）",
    };
  }

  const started = Date.now();
  try {
    const settings = await getSettings();
    const state = await getState();
    const runtime = await getRuntime();

    // 每个 UP 查完立即落库：手机推送是逐个发的，面板轮询要能同步看到，不能等整轮结束
    let histCursor = 0;
    let logCursor = 0;
    const onRow = async (
      row: SnapshotRow,
      ctx: { state: UpStates; logs: LogItem[]; history: HistoryItem[] }
    ) => {
      try {
        await saveState(ctx.state);
        const snap = await getSnapshot();
        const i = snap.findIndex((x) => x.mid === row.mid);
        if (i >= 0) snap[i] = row;
        else snap.push(row);
        await saveSnapshot(snap);
        const newHist = ctx.history.slice(histCursor);
        histCursor += newHist.length;
        if (newHist.length) await pushHistory(newHist);
        const newLogs = ctx.logs.slice(logCursor);
        logCursor += newLogs.length;
        if (newLogs.length) await appendLogs(newLogs);
      } catch {
        /* 逐条落库失败不致命：整轮结束时还会完整落一遍 */
      }
    };

    const { result, state: newState } = await runCheck(settings, state, undefined, {
      trigger,
      onRow,
    });

    // ---- 连续失败统计 ----
    const extraLogs: LogItem[] = [];
    let failStreak: number;
    let alerted: boolean;
    if (result.allFailed) {
      failStreak = runtime.fail_streak + 1;
      alerted = runtime.alerted;
    } else {
      failStreak = 0;
      alerted = false;
      if (runtime.fail_streak > 0) {
        extraLogs.push({
          ts: fmtClock(Date.now() / 1000),
          level: "ok",
          text: `抓取已恢复正常（此前连续失败 ${runtime.fail_streak} 轮）`,
        });
      }
    }

    const errLogs = result.logs.filter((l) => l.level === "err");
    const lastErr = errLogs.length
      ? errLogs[errLogs.length - 1].text
      : runtime.last_err;

    // ---- 连续失败告警（每次故障只推一次）----
    if (result.allFailed) {
      alerted = await maybeAlert(
        settings,
        { fail_streak: failStreak, alerted, last_err: lastErr },
        (level, text) =>
          extraLogs.push({ ts: fmtClock(Date.now() / 1000), level, text })
      );
    }

    const lastStatus: "ok" | "partial" | "fail" | "never" =
      result.total === 0
        ? "never"
        : result.ok === result.total
          ? "ok"
          : result.ok > 0
            ? "partial"
            : "fail";

    await saveState(newState);
    await saveRuntime({
      fail_streak: failStreak,
      alerted,
      last_err: lastErr,
      last_run: Math.floor(Date.now() / 1000),
      last_ok: result.ok,
      last_total: result.total,
      last_status: lastStatus,
    });
    await pushHistory(result.history.slice(histCursor));
    await appendLogs([
      ...extraLogs,
      ...result.logs.slice(logCursor),
    ]);
    await saveSnapshot(result.snapshot);

    return {
      ok: true,
      trigger,
      total: result.total,
      succeeded: result.ok,
      failed: result.err,
      newVideos: result.history.length,
      allFailed: result.allFailed,
      failStreak,
      elapsedMs: Date.now() - started,
      storage: storageMode(),
      snapshot: result.snapshot,
    };
  } finally {
    await releaseLock(lock);
  }
}
