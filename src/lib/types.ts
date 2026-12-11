// 全局类型定义

export type ChannelType = "bark" | "serverchan" | "wecom" | "dingtalk" | "webhook";

export interface Channel {
  type: ChannelType;
  target: string;
}

/** 监控平台：B站 UP 主 或 YouTube 频道 */
export type Platform = "bilibili" | "youtube";

/** 解析出来的一条监控目标。mid 即状态键：B站为数字 mid，YouTube 为 UC 开头的频道 ID（或未解析成功的 @handle） */
export interface UpEntry {
  platform: Platform;
  mid: string;
  alias: string;
}

/** 单次接口抓到的视频信息。url 为视频链接（B站可由 bvid 推导，YouTube 必须自带） */
export interface VideoInfo {
  bvid: string;
  title: string;
  pub_ts: number;
  name: string;
  src: string; // 来源接口名，用于「接口记忆」
  url?: string;
  duration?: number; // 视频时长（秒）；RSSHub/YouTube 的 RSS 不带，抓不到就不填
}

/** 每个 UP 主的持久化状态 */
export interface UpState {
  bvid: string;
  title: string;
  pub_ts: number;
  name: string;
  seen: string[]; // 最近见过的 bvid（上限 20），用于识别删稿/置顶
  src: string;    // 上次成功的接口名
  url?: string;   // 最新视频链接（YouTube 用；B站可由 bvid 推导）
  duration?: number; // 视频时长（秒）；换视频且新接口没带时会清零，不会拿旧视频的充数
}

export type UpStates = Record<string, UpState>;

/** 一条更新记录 */
export interface HistoryItem {
  ts: string;
  mid: string;
  name: string;
  title: string;
  bvid: string;
  url?: string;
  duration?: number;  // 视频时长（秒），抓不到为 0
  title_edit?: string; // 人工修改后的标题（空缺=用原标题）；发布时优先用它
}

/** 可配置项（对应桌面版的 config.json 里与监控相关的部分） */
export interface Settings {
  up_text: string;
  channels: Channel[];
  cookie: string;
  fail_alert: boolean;
  interval_hours: number;
  /** 消息通知总开关：关闭后不再向任何通道推送（更新记录仍会保留） */
  notify_enabled: boolean;
  /** AI 标题改写用的 API Key（Agnes AI，OpenAI 兼容）；空 = 未启用「AI标题」按钮 */
  ai_key: string;
}

/** 运行期状态（跨次调用持久化） */
export interface RuntimeState {
  fail_streak: number;
  alerted: boolean;
  last_err: string;
  last_run: number;
  last_ok: number;
  last_total: number;
  last_status: "ok" | "partial" | "fail" | "never";
}

/** 一条日志 */
export interface LogItem {
  ts: string;
  level: "info" | "ok" | "warn" | "err";
  text: string;
}

/** 监控列表里的一行 */
export interface SnapshotRow {
  mid: string;
  name: string;
  title: string;
  state: "ok" | "new" | "err" | "wait";
  when: string;
  bvid: string;
  url?: string;
  platform?: Platform;
  home_url?: string; // 该 UP 主/频道的主页链接（点名称跳转用）
  pub_ts?: number;   // 最新视频的发布时间（秒），面板在标题前展示日期
  duration?: number; // 最新视频的时长（秒），面板在标题前的【】里随日期一起展示
}

/** 一次检查的结果 */
export interface RoundResult {
  total: number;
  ok: number;
  err: number;
  snapshot: SnapshotRow[];
  logs: LogItem[];
  history: HistoryItem[];
  allFailed: boolean;
  failStreak: number;
  alerted: boolean;
  nextRetryHint: string;
}

/** 「发布」数据里的一条视频（面板选中后保存的公开信息） */
export interface PublishedVideo {
  time: string;
  up: string;
  title: string;
  url: string;
  duration?: number; // 视频时长（秒），抓不到为 0
}

/** 「发布」按钮保存的 JSON，每次发布整份覆盖为最新选中内容 */
export interface PublishedData {
  updatedAt: string;
  count: number;
  videos: PublishedVideo[];
  /** 外部软件「发布完成」回执后置位：面板据此清空选中并提示重新选择 */
  done?: boolean;
}

/**
 * 最近一次「发布任务」的结果（面板顶部卡片展示用）。
 *
 * 由外部发布程序回传：
 *   - 全部成功 → 它本来就会调 `/api/published/done`，顺带把条数报上来（或由服务端按清空前的条数推断）
 *   - 有失败   → 它不会调 done（列表要保留以便补发），改调 `/api/published/report` 把成败条数报上来
 */
export interface PublishResult {
  /** 完成时间（秒级时间戳） */
  at: number;
  /** 成功条数 */
  ok: number;
  /** 失败条数 */
  fail: number;
  /** 本次任务总条数 */
  total: number;
  /** 数据来源：done（发布完成回执）/ report（结果上报）/ manual（面板手动触发） */
  source: string;
  /** 备注（可选，原样展示） */
  note?: string;
}
