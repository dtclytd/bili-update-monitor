// 面板用的状态查询：运行状态 + 监控列表快照 + 存储模式 + 设置摘要

import { authorize, unauthorized } from "@/lib/auth";
import { fmtTs, parseUpLines } from "@/lib/config";
import {
  getPublishResult,
  getRuntime,
  getSettings,
  getSnapshot,
  getState,
  getLockHolder,
  storageMode,
} from "@/lib/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  const [runtime, snapshot, settings, lock, state, publishResult] = await Promise.all([
    getRuntime(),
    getSnapshot(),
    getSettings(),
    getLockHolder(),
    getState(),
    getPublishResult(),
  ]);

  // 旧快照行没有 pub_ts/duration（后加的字段），从监控状态兜底补上，
  // 免得面板要等下一轮检查才能看到日期和时长
  for (const row of snapshot) {
    if (row.pub_ts == null) row.pub_ts = state[row.mid]?.pub_ts || 0;
    if (row.duration == null) row.duration = state[row.mid]?.duration || 0;
  }

  const ups = parseUpLines(settings.up_text);

  return Response.json({
    ok: true,
    storage: storageMode(),
    auth: a.via,
    runtime,
    snapshot,
    checking: !!lock,
    // 最近一次发布结果（面板顶部卡片）；atText 由服务端按东八区格式化成「MM-DD HH:MM」，
    // 避免浏览器时区差异，也和「上次检查」卡片的显示风格一致
    publishResult: publishResult
      ? { ...publishResult, atText: fmtTs(publishResult.at) }
      : null,
    settings: {
      upCount: ups.length,
      channelCount: (settings.channels || []).filter((c) => (c.target || "").trim()).length,
      cookieSet: !!settings.cookie,
      aiKeySet: !!settings.ai_key,
      failAlert: settings.fail_alert,
      intervalHours: settings.interval_hours,
      notifyEnabled: settings.notify_enabled,
    },
    now: Math.floor(Date.now() / 1000),
  });
}
