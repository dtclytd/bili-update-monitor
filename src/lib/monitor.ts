// 一轮检查的完整逻辑（对应桌面版 MonitorWorker._round / _handle / _maybe_alert）

import { BiliClient, expandShortLinks } from "./bili";
import {
  FAIL_ALERT_ROUNDS,
  SEEN_MAX,
  cookieTicketExpiry,
  fmtClock,
  fmtTs,
  parseUpLines,
  unparsedUrlLines,
} from "./config";
import { pushAll } from "./push";
import { expandYouTubeLinks, latestYouTubeVideo } from "./youtube";
import type {
  HistoryItem,
  LogItem,
  RoundResult,
  Settings,
  SnapshotRow,
  UpEntry,
  UpStates,
  VideoInfo,
} from "./types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 监控对象的主页链接（面板里点击名称跳转用） */
function homeUrl(platform: "bilibili" | "youtube", mid: string): string {
  if (platform === "youtube") {
    return mid.startsWith("UC")
      ? `https://www.youtube.com/channel/${mid}`
      : `https://www.youtube.com/${mid}`;
  }
  return `https://space.bilibili.com/${mid}`;
}

/**
 * 单次函数的时间预算（毫秒）。留足余量，避免撞上 Vercel 的函数时长上限。
 * 默认 280s（Hobby 硬上限 300s，留 20s 收尾保存状态）。总窗口受平台限制不能更大，
 * 所以「随 UP 数变化」靠的是下面按剩余 UP 数自适应分配重试深度。
 */
const TIME_BUDGET_MS = Number(process.env.CHECK_TIME_BUDGET_MS || 280000);

/**
 * 估算一次完整抓取尝试的耗时上限（毫秒）：为每个未检查的 UP 预留的保底成本。
 *
 * ⚠️ 这个值直接决定「重试深度随剩余 UP 数自适应」的结果，调不好会出现
 *    「整轮开头那批 UP 永远只试 1 次、失败了也不重试」——而实测**风控恰好集中在整轮开头**，
 *    于是最需要重试的那批反而没有重试机会。
 *    按当前节奏（间隔 4~6.5s + 一次请求）实际单 UP 成本约 7s，这里取 10s 留点余量。
 */
const ATTEMPT_COST_MS = Number(process.env.CHECK_ATTEMPT_COST_MS || 10000);

/** 处理完一个 UP 后停顿一下，温和限速，避免触发风控 */
const POLITE_MIN = Number(process.env.CHECK_POLITE_MIN_MS || 4000);
const POLITE_MAX = Number(process.env.CHECK_POLITE_MAX_MS || 6500);

/**
 * 命中风控后，下一个 UP 之前额外等待的时间（毫秒）。
 * B站 的 -352 是按 IP 打分的，命中后具有粘性：继续密集请求会让整轮后面的 UP 一起失败。
 * 宁可慢一点，也不要「一次全灭」。
 */
const RISK_BACKOFF_MS = Number(process.env.CHECK_RISK_BACKOFF_MS || 12000);
/** 一轮里风控降温等待的总预算（毫秒），避免把时间预算全耗在等待上 */
const RISK_BACKOFF_BUDGET_MS = Number(process.env.CHECK_RISK_BACKOFF_BUDGET_MS || 48000);

/** 判断一条错误信息是不是 B站 风控 */
const isRiskMsg = (m: string) => /风控|412|-352|-799/.test(m);

/**
 * Cookie 里的 bili_ticket 过期提示。
 *
 * 事实澄清（2026-10-12 实测）：`bili_ticket` 是浏览器会自动续签的短命凭据（约 3 天），
 * 一次复制出来的 Cookie 不会跟着更新，所以放久了这个字段确实会过期。
 * 但**实测它并不是风控（-352）的主因** —— 拿「有效 ticket」和「人为改成过期值」做对照，
 * 各 3 次请求全部 `code=0` 成功。主因是机房 IP 的请求量被打分。
 * 所以这里只作**低优先级提示**，不要写成「换个 Cookie 就好了」误导用户。
 * 返回要追加的提示文案（不需要提示时返回空串）。
 */
export function cookieExpiryHint(cookie: string): string {
  const exp = cookieTicketExpiry(cookie);
  if (!exp || exp * 1000 > Date.now()) return "";
  return (
    `  └ 顺带一提：Cookie 里的 bili_ticket 已于 ${fmtTs(exp)} 过期` +
    `（这个字段浏览器会自动续签，一次复制出来的 Cookie 不会）。` +
    `实测它**不是**风控主因，不用急着重新复制`
  );
}

/** 单个 UP 抓取失败后的重试：最多尝试 RETRY_MAX 次（含首次），每次间隔 RETRY_WAIT_MS */
const RETRY_MAX = Number(process.env.CHECK_RETRY_MAX || 5);
const RETRY_WAIT_MS = Number(process.env.CHECK_RETRY_WAIT_MS || 10000);

export interface CheckOutcome {
  result: RoundResult;
  state: UpStates;
}

/**
 * 跑一轮检查。
 * @param settings 当前设置
 * @param state    上一次的 UP 状态（会被复制后更新，不原地改）
 * @param opts     测试注入用：retryWaitMs / timeBudgetMs / attemptCostMs / politeMs（线上走环境变量默认值）；
 *                 trigger 写进开始日志；onRow 在每个 UP 查完后立即回调（用于逐个落库，
 *                 手机推送已逐个发出，面板轮询要能同步看到，不能等整轮结束）
 */
export async function runCheck(
  settings: Settings,
  state: UpStates,
  clientOverride?: BiliClient,
  opts?: {
    retryWaitMs?: number;
    timeBudgetMs?: number;
    attemptCostMs?: number;
    politeMs?: number;
    /** 命中风控后额外等待的毫秒数（测试用；线上走 CHECK_RISK_BACKOFF_MS） */
    riskBackoffMs?: number;
    /** 一轮里风控降温等待的总预算（测试用；线上走 CHECK_RISK_BACKOFF_BUDGET_MS） */
    riskBackoffBudgetMs?: number;
    trigger?: string;
    onRow?: (
      row: SnapshotRow,
      ctx: { state: UpStates; logs: LogItem[]; history: HistoryItem[] }
    ) => Promise<void>;
  }
): Promise<CheckOutcome> {
  const logs: LogItem[] = [];
  const history: HistoryItem[] = [];
  const snapshot: SnapshotRow[] = [];
  const newState: UpStates = { ...state };

  const log = (level: LogItem["level"], text: string) =>
    logs.push({ ts: fmtClock(Date.now() / 1000), level, text });

  // B站 App 分享出来的基本都是 b23.tv 短链，先就地展开再解析；
  // YouTube @handle 也在这里展开成频道 ID（RSS 只认 UC 开头的 ID）。
  // 展开失败的原样保留，会在下面被 unparsedUrlLines 抓到并提示。
  let upText = await expandShortLinks(settings.up_text);
  upText = await expandYouTubeLinks(upText);
  const ups = parseUpLines(upText);

  // 解析不出来但看起来像链接的行 —— 出声提示，避免静默丢弃
  for (const bad of unparsedUrlLines(upText)) {
    log("warn", `· 这行没解析出 UP 主，已跳过：${bad}`);
  }

  if (!ups.length) {
    log("warn", "监控列表为空，本轮没有可检查的 UP 主");
    return {
      state: newState,
      result: {
        total: 0,
        ok: 0,
        err: 0,
        snapshot,
        logs,
        history,
        allFailed: false,
        failStreak: 0,
        alerted: false,
        nextRetryHint: "",
      },
    };
  }

  log(
    "info",
    `开始检查 ${ups.length} 个 UP 主${opts?.trigger ? `（触发：${opts.trigger}）` : ""}` +
      `，相邻间隔 ${Math.round(POLITE_MIN / 1000)}~${Math.round(POLITE_MAX / 1000)}s`
  );

  const client = clientOverride || new BiliClient(settings.cookie);
  const deadline = Date.now() + (opts?.timeBudgetMs ?? TIME_BUDGET_MS);
  const attemptCost = opts?.attemptCostMs ?? ATTEMPT_COST_MS;
  let ok = 0;
  let err = 0;
  let waitCount = 0;
  let riskHinted = false;
  let riskBackoffUsed = 0;
  let skipped: typeof ups = [];

  /** 温和限速：每个 UP 之间都停一下（成功/失败路径都要，否则失败时会形成密集连击） */
  const politeWait = async () =>
    sleep(opts?.politeMs ?? POLITE_MIN + Math.random() * (POLITE_MAX - POLITE_MIN));

  /**
   * 风控降温：命中风控后额外等待一段（受整轮预算约束）。
   * 返回实际等待的毫秒数。
   */
  const riskBackoff = async (): Promise<number> => {
    const maxWait = opts?.riskBackoffMs ?? RISK_BACKOFF_MS;
    const budget = opts?.riskBackoffBudgetMs ?? RISK_BACKOFF_BUDGET_MS;
    const left = budget - riskBackoffUsed;
    const wait = Math.min(maxWait, Math.max(0, left));
    if (wait <= 0) return 0;
    riskBackoffUsed += wait;
    await sleep(wait);
    return wait;
  };

  for (let i = 0; i < ups.length; i++) {
    const { mid, alias, platform } = ups[i];

    if (Date.now() > deadline) {
      skipped = ups.slice(i);
      log(
        "warn",
        `· 本轮时间预算（${Math.round(TIME_BUDGET_MS / 1000)}s）已用完，` +
          `剩余 ${skipped.length} 个 UP 主下一轮再查`
      );
      break;
    }

    const prefer = newState[mid]?.src || "";
    const label = alias || newState[mid]?.name || (platform === "youtube" ? mid : `UP${mid}`);
    const retryWaitMs = opts?.retryWaitMs ?? RETRY_WAIT_MS;

    // 重试深度随剩余时间/剩余 UP 数自适应：
    // 给每个还没检查的 UP 预留「至少一次完整抓取」的成本，剩下的时间才轮到本 UP 重试。
    // 队列紧张时少重试、宽松时重试到上限，保证每个 UP 每轮至少被检查一次。
    const remainingUps = ups.length - i;
    const timeLeft = Math.max(0, deadline - Date.now());
    const myBudget = timeLeft - (remainingUps - 1) * attemptCost;
    const maxAttempts = Math.max(
      1,
      Math.min(RETRY_MAX, Math.floor((myBudget - attemptCost) / retryWaitMs) + 1)
    );

    // 抓取失败不立刻判死：等一会儿再试，连续 maxAttempts 次都失败才算失败
    let info: VideoInfo | null = null;
    let lastMsg = "";
    let timedOut = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        info =
          platform === "youtube"
            ? await latestYouTubeVideo(mid)
            : await client.latestVideo(mid, prefer);
        if (attempt > 1) log("ok", `· ${label} 第 ${attempt} 次尝试成功`);
        break;
      } catch (e) {
        lastMsg = String((e as Error)?.message || e);
        if (attempt >= maxAttempts) break;
        log(
          "warn",
          `· ${label} 第 ${attempt}/${maxAttempts} 次失败，` +
            `${Math.round(retryWaitMs / 1000)} 秒后重试：${lastMsg}`
        );
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        await sleep(retryWaitMs);
      }
    }

    if (!info) {
      const st = newState[mid] || ({} as any);
      if (timedOut) {
        // 时间预算耗尽不算失败：按「等待中」处理，下轮自动再查
        waitCount++;
        log("warn", `· ${label} 时间预算将耗尽，本轮不再重试，下轮再查`);
        const row: SnapshotRow = {
          mid,
          name: label,
          title: st.title || "—",
          state: "wait",
          when: "—",
          bvid: st.bvid || "",
          url: st.url || "",
          pub_ts: st.pub_ts || 0,
          duration: st.duration || 0,
          platform,
          home_url: homeUrl(platform, mid),
        };
        snapshot.push(row);
        if (opts?.onRow) await opts.onRow(row, { state: newState, logs, history });
        continue;
      }
      err++;
      log("err", `· ${label} 连续 ${maxAttempts} 次尝试仍失败：${lastMsg}`);
      if (!riskHinted && isRiskMsg(lastMsg)) {
        riskHinted = true;
        log(
          "warn",
          "  └ 这是 B站 风控。根治办法：在「设置」里填入浏览器 Cookie" +
            "（SESSDATA / buvid3 等），之后基本不会再被拦"
        );
        const hint = cookieExpiryHint(settings.cookie);
        if (hint) log("warn", hint);
      }
      const row: SnapshotRow = {
        mid,
        name: label,
        title: st.title || "—",
        state: "err",
        when: fmtClock(Date.now() / 1000),
        bvid: st.bvid || "",
        url: st.url || "",
        pub_ts: st.pub_ts || 0,
        duration: st.duration || 0,
        platform,
        home_url: homeUrl(platform, mid),
      };
      snapshot.push(row);
      if (opts?.onRow) await opts.onRow(row, { state: newState, logs, history });
      // 风控 → 降温等待；其它失败 → 普通限速。失败路径原来直接 continue，
      // 于是连续失败的 UP 会挤成一串密集请求，正是风控最容易升级的时候。
      if (isRiskMsg(lastMsg)) {
        const waited = await riskBackoff();
        if (waited) log("info", `  └ 风控降温：暂停 ${Math.round(waited / 1000)} 秒再继续`);
      } else {
        await politeWait();
      }
      continue;
    }

    ok++;
    let name = alias || info.name || newState[mid]?.name || "";
    if (!name && platform !== "youtube") {
      // B站：解析不出名字时调一次卡片接口兜底
      name = (await client.fetchName(mid)) || `UP${mid}`;
      await sleep(300);
    }
    if (!name) name = `UP${mid}`;

    const r = await handle(mid, name, info, newState, settings, log, history);
    const row: SnapshotRow = {
      mid,
      name,
      title: (info.title || "").trim(),
      state: r === "new" ? "new" : r === "skip" ? "err" : "ok",
      when: fmtClock(Date.now() / 1000),
      bvid: info.bvid,
      url: info.url || "",
      pub_ts: info.pub_ts || 0,
      duration: newState[mid]?.duration || 0,
      platform,
      home_url: homeUrl(platform, mid),
    };
    snapshot.push(row);
    if (opts?.onRow) await opts.onRow(row, { state: newState, logs, history });

    if (i < ups.length - 1) {
      await politeWait();
    }
  }

  // 因超时未检查的，补一行「等待中」
  for (const { mid, alias, platform } of skipped) {
    const st = newState[mid] || ({} as any);
    snapshot.push({
      mid,
      name: alias || st.name || `UP${mid}`,
      title: st.title || "—",
      state: "wait",
      when: "—",
      bvid: st.bvid || "",
      url: st.url || "",
      pub_ts: st.pub_ts || 0,
      duration: st.duration || 0,
      platform,
      home_url: homeUrl(platform, mid),
    });
  }

  // 连续失败统计 + 告警
  const total = ups.length;
  // 一个都没成功就算「全部失败」——包括因时间预算只跑到「等待中」的情况，
  // 否则重度风控时 err 恒为 0，连续失败告警会永远不触发
  const allFailed = total > 0 && ok === 0 && (err > 0 || waitCount > 0);
  let nextRetryHint = "";
  let failStreak = 0;
  let alerted = false;

  if (allFailed) {
    failStreak = 1; // 调用方会把它累加到 runtime.fail_streak
    log(
      "warn",
      `本轮全部失败（已连续 ${failStreak} 轮），建议尽快检查 Cookie / 网络`
    );
    nextRetryHint = "本轮全部失败，可稍后在面板点「立即检查」重试";
  } else {
    log("info", `本轮完成：${ok}/${total} 成功${err ? `，${err} 个失败` : ""}`);
  }

  return {
    state: newState,
    result: {
      total,
      ok,
      err,
      snapshot,
      logs,
      history,
      allFailed,
      failStreak,
      alerted,
      nextRetryHint,
    },
  };
}

export interface SingleCheckOutcome {
  /** 替换进整张快照的那一行 */
  row: SnapshotRow;
  logs: LogItem[];
  history: HistoryItem[];
  outcome: "base" | "new" | "silent" | "ok" | "skip" | "err";
  /** outcome 为 err 时给前端看的失败原因 */
  message: string;
}

/**
 * 单独检查一个 UP（监控列表的「检查」按钮）。复用 runCheck 的重试节奏和 handle
 * 状态机（含推送、历史记录），只是范围缩到一个 UP、不设时间预算。
 * 传入的 state 会被复制后原样返回给调用方持久化（与 runCheck 相同约定）。
 */
export async function checkSingleUp(
  settings: Settings,
  state: UpStates,
  entry: UpEntry
): Promise<SingleCheckOutcome> {
  const logs: LogItem[] = [];
  const history: HistoryItem[] = [];
  const log = (level: LogItem["level"], text: string) =>
    logs.push({ ts: fmtClock(Date.now() / 1000), level, text });

  const { mid, alias, platform } = entry;
  const client = new BiliClient(settings.cookie);
  const label = alias || state[mid]?.name || (platform === "youtube" ? mid : `UP${mid}`);

  let info: VideoInfo | null = null;
  let lastMsg = "";
  for (let attempt = 1; attempt <= RETRY_MAX; attempt++) {
    try {
      info =
        platform === "youtube"
          ? await latestYouTubeVideo(mid)
          : await client.latestVideo(mid, state[mid]?.src || "");
      if (attempt > 1) log("ok", `· ${label} 第 ${attempt} 次尝试成功`);
      break;
    } catch (e) {
      lastMsg = String((e as Error)?.message || e);
      if (attempt >= RETRY_MAX) break;
      log(
        "warn",
        `· ${label} 第 ${attempt}/${RETRY_MAX} 次失败，` +
          `${Math.round(RETRY_WAIT_MS / 1000)} 秒后重试：${lastMsg}`
      );
      await sleep(RETRY_WAIT_MS);
    }
  }

  if (!info) {
    const st = state[mid] || ({} as any);
    log("err", `· ${label} 连续 ${RETRY_MAX} 次尝试仍失败：${lastMsg}`);
    if (isRiskMsg(lastMsg)) {
      log(
        "warn",
        "  └ 这是 B站 风控。根治办法：在「设置」里填入浏览器 Cookie" +
          "（SESSDATA / buvid3 等），之后基本不会再被拦"
      );
      const hint = cookieExpiryHint(settings.cookie);
      if (hint) log("warn", hint);
    }
    return {
      row: {
        mid,
        name: label,
        title: st.title || "—",
        state: "err",
        when: fmtClock(Date.now() / 1000),
        bvid: st.bvid || "",
        url: st.url || "",
        pub_ts: st.pub_ts || 0,
        duration: st.duration || 0,
        platform,
        home_url: homeUrl(platform, mid),
      },
      logs,
      history,
      outcome: "err",
      message: lastMsg,
    };
  }

  let name = alias || info.name || state[mid]?.name || "";
  if (!name && platform !== "youtube") {
    name = (await client.fetchName(mid)) || `UP${mid}`;
    await sleep(300);
  }
  if (!name) name = `UP${mid}`;

  const r = await handle(mid, name, info, state, settings, log, history);
  return {
    row: {
      mid,
      name,
      title: (info.title || "").trim(),
      state: r === "new" ? "new" : r === "skip" ? "err" : "ok",
      when: fmtClock(Date.now() / 1000),
      bvid: info.bvid,
      url: info.url || "",
      pub_ts: info.pub_ts || 0,
      duration: state[mid]?.duration || 0,
      platform,
      home_url: homeUrl(platform, mid),
    },
    logs,
    history,
    outcome: r,
    message: "",
  };
}

/**
 * 单个 UP 的状态机。返回：
 * new（新视频，含「首次监控」——会把当前最新视频记为一次更新）/ silent（静默更新）/
 * ok（无变化）/ skip（无有效 bvid）。base 已不再产生（保留在类型里兼容旧数据）。
 */
async function handle(
  mid: string,
  name: string,
  info: VideoInfo,
  state: UpStates,
  settings: Settings,
  log: (level: LogItem["level"], text: string) => void,
  history: HistoryItem[]
): Promise<"base" | "new" | "silent" | "ok" | "skip"> {
  const bvid = info.bvid || "";
  if (!bvid) {
    // 防御：绝不能把空 bvid 当成「新视频」——会推一条 .../video/ 的废通知
    log("warn", `· ${name} 返回的数据里没有有效 bvid，本轮跳过`);
    return "skip";
  }
  const title = (info.title || "").trim();
  let pub = 0;
  try {
    pub = parseInt(String(info.pub_ts ?? 0), 10) || 0;
  } catch {
    pub = 0; // 接口偶尔给非数字串，不能让它打断整轮
  }
  const cur = state[mid] || ({} as any);
  const seen: string[] = Array.isArray(cur.seen) ? [...cur.seen] : [];
  const src = info.src || "";
  const url = info.url || "";
  // 时长：接口带了用接口的；同一条视频被没有时长字段的接口抓到时保留旧值；
  // 换了新视频但接口没带（RSSHub）就清零，不能拿上一条视频的时长充数
  const dur = info.duration ?? (bvid === cur.bvid ? cur.duration ?? 0 : 0);

  const save = (seenList: string[]) => {
    // 去重后截断：重建基线（例如新增频道重置状态后）时，bvid 可能已在 seen 里，
    // 不去重会重复占用名额、白白挤掉更早的记录
    const seenUniq = Array.from(new Set(seenList)).slice(0, SEEN_MAX);
    // 顺便记住这次是哪个接口拿到的，下轮优先用它，少打无效请求
    state[mid] = { bvid, title, pub_ts: pub, name, seen: seenUniq, src, url, duration: dur };
  };

  if (!cur.bvid) {
    // 首次监控到这个频道（刚添加）：把当前最新视频当成一次更新——写进「更新记录」并推送。
    // 用户明确要求：新添加频道的最新视频要出现在更新记录里（不再只静默建基线）。
    // 注意：推送受「消息通知」总开关控制，关掉开关则只记录不推送。
    save([bvid, ...seen].slice(0, SEEN_MAX));
    log("info", `· ${name} 首次监控，把当前最新视频记为一次更新`);
    await notify(settings, mid, name, title, bvid, info, log, history);
    return "new";
  }

  const changed = bvid !== cur.bvid;
  if (changed && !seen.includes(bvid)) {
    save([bvid, ...seen].slice(0, SEEN_MAX));
    await notify(settings, mid, name, title, bvid, info, log, history);
    return "new";
  }
  if (changed) {
    // 首位变了但属于已知视频（多半是删稿/置顶），静默更新
    save(seen);
    log("warn", `· ${name} 最新视频变为已知视频《${title || bvid}》，静默更新`);
    return "silent";
  }
  save(seen);
  return "ok";
}

async function notify(
  settings: Settings,
  mid: string,
  name: string,
  title: string,
  bvid: string,
  info: VideoInfo,
  log: (level: LogItem["level"], text: string) => void,
  history: HistoryItem[]
): Promise<void> {
  // YouTube 的 info 自带链接；B站由 bvid 推导
  const url = info.url || `https://www.bilibili.com/video/${bvid}`;
  const head = `${name} 更新了`;
  const body = `${title || bvid}\n${url}`;
  log(
    "ok",
    `★ ${name} 有新视频：《${title || bvid}》${bvid}（来源：${info.src || ""}）`
  );

  // 与桌面版一致：检测到新视频立刻向所有通道推送；一个通道失败不影响其它
  // 「消息通知」总开关关闭时跳过推送，但更新记录照旧保留
  const chans = (settings.channels || []).filter(
    (c) => typeof c?.target === "string" && c.target.trim()
  );
  if (settings.notify_enabled === false) {
    log("warn", "  └ 消息通知已关闭，跳过推送");
  } else if (!chans.length) {
    log("warn", "  └ 没有配置推送通道，跳过推送");
  } else {
    try {
      const { ok, errs } = await pushAll(chans, head, body, url);
      log(ok ? "ok" : "err", `  └ 推送成功 ${ok}/${chans.length}`);
      for (const e of errs) log("err", `     ${e}`);
    } catch (e) {
      log("err", `  └ 推送异常：${String((e as Error)?.message || e)}`);
    }
  }

  // 记一条历史：通知可能被划掉，这里留个底
  history.push({
    ts: fmtTs(Date.now() / 1000),
    mid,
    name,
    title: title || bvid,
    bvid,
    url,
    duration: info.duration || 0,
  });
}

/** 连续失败达到阈值时推一条告警（每次故障只推一次） */
export async function maybeAlert(
  settings: Settings,
  runtime: { fail_streak: number; alerted: boolean; last_err: string },
  log: (level: LogItem["level"], text: string) => void
): Promise<boolean> {
  if (runtime.fail_streak < FAIL_ALERT_ROUNDS || runtime.alerted) return runtime.alerted;
  if (!settings.fail_alert) return runtime.alerted;
  // 总开关关闭时不推送告警（也不置 alerted，重新开启后仍能补推）
  if (settings.notify_enabled === false) {
    log("warn", `⚠ 连续 ${runtime.fail_streak} 轮全部失败，但消息通知已关闭，跳过告警推送`);
    return runtime.alerted;
  }

  const head = "B站监控异常";
  const body =
    `已连续 ${runtime.fail_streak} 轮没能抓到任何 UP 主的更新，监控实际上是失效的。\n` +
    `多半是被 B站风控了 —— 请在监控面板的「设置」里填入浏览器 Cookie 可以大幅改善。\n` +
    `最后一条错误：${(runtime.last_err || "未知").slice(0, 180)}`;
  log("err", `⚠ 连续 ${runtime.fail_streak} 轮全部失败，已推送告警`);
  await pushAll(settings.channels, head, body);
  return true;
}
