"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const LS_KEY = "bm_dashboard_token";

/** 频道名解析：失败后的重试冷却（毫秒）与设置页停留时的重试节拍（毫秒） */
const NAME_RETRY_COOLDOWN_MS = 30000;
const NAME_RETRY_TICK_MS = 60000;

type Tab = "list" | "history" | "published" | "logs" | "settings";

/** 更新记录一行的选中键：时间 + 视频标识（bvid/url/标题兜底），刷新后仍能对上 */
function histKey(h: any): string {
  return `${h.ts}|${h.bvid || h.url || h.title}`;
}

/** 从视频链接里取视频 ID（B站 BV 号 / YouTube video id），用于把「发布数据」和「更新记录」对上 */
function videoIdOf(url: string): string {
  const s = String(url || "");
  const bv = s.match(/BV[0-9A-Za-z]{10}/);
  if (bv) return bv[0];
  const yt = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  return yt ? yt[1] : "";
}

/** 行的平台标识：优先用快照自带字段，旧快照按 mid 形态推断 */
function platformOf(r: any): "bilibili" | "youtube" {
  if (r?.platform) return r.platform;
  return /^UC|^@/.test(r?.mid || "") ? "youtube" : "bilibili";
}

/** UP 主/频道的主页链接：优先用快照自带字段，旧快照按 mid 推导 */
function homeOf(r: any): string {
  if (r?.home_url) return r.home_url;
  const mid = r?.mid || "";
  if (platformOf(r) === "youtube") {
    return /^UC/.test(mid)
      ? `https://www.youtube.com/channel/${mid}`
      : `https://www.youtube.com/${mid}`;
  }
  return `https://space.bilibili.com/${mid}`;
}

function fmtTime(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 最新视频的发布日期：当年显示 MM-DD，往年带上年份 */
function fmtPubDate(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/**
 * 敏感输入框（Cookie / 面板口令）该用什么 type。
 * 它们不是登录密码，用 type="password" 会被浏览器当成密码框，输入后弹「保存密码」。
 * 支持 CSS 圆点遮罩（Chrome/Edge/Safari）时改用 type="text" + .secret 伪装成密码框，
 * 浏览器就不再当它是密码框；不支持（如 Firefox）则退回 type="password" 保证遮罩。
 */
function secretInputType(): "text" | "password" {
  if (typeof window === "undefined" || typeof CSS === "undefined" || !CSS.supports) {
    return "password";
  }
  return CSS.supports("-webkit-text-security", "disc") ? "text" : "password";
}

/** 视频时长（秒）→ "MM:SS" / "H:MM:SS"；没有返回空串。分钟始终补零（4:10 → 04:10） */
function fmtDur(s?: number): string {
  if (!s || s <= 0) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

/** 要添加的行是否已在列表里：整行相同，或与现有行共享任一词。
 *  覆盖「链接」和「备注名 链接」两种写法，忽略末尾斜杠与大小写差异 */
function upLineExists(input: string, text: string): boolean {
  const norm = (s: string) => s.trim().replace(/\/+$/, "").toLowerCase();
  const inWords = norm(input).split(/\s+/).filter(Boolean);
  if (!inWords.length) return false;
  return text.split("\n").some((raw) => {
    const words = raw.split(/\s+/).filter(Boolean).map(norm);
    if (!words.length) return false;
    if (words.join(" ") === inWords.join(" ")) return true;
    return inWords.some((w) => words.includes(w));
  });
}

/** 设置页监控对象列表的一行：原始行 + 名称 + 链接 + 标识 + 备注名 */
interface UpListEntry {
  raw: string;
  name: string;
  link: string;
  mid: string;
  alias: string;
  platform: "bilibili" | "youtube";
}

/** 把 up_text 的一行解析成 名称 + 链接。
 *  名称优先级：行内备注名 > 实时解析出的名字（nameMap）> 监控快照里的频道名 > mid 本身。
 *  nameMap 是「添加链接时实时抓到的名字」，抓不到就先显示 mid，之后再更新 */
function parseUpLine(
  line: string,
  snap: any[],
  nameMap: Record<string, string>
): UpListEntry | null {
  const raw = line.trim();
  if (!raw) return null;
  const m = raw.match(/(https?:\/\/\S+)/);
  const link = m ? m[1] : raw;
  const alias = m ? raw.slice(0, m.index ?? 0).trim() : "";
  let mid = "";
  let platform: "bilibili" | "youtube" = "bilibili";
  const bili = link.match(/space\.bilibili\.com\/(\d+)/);
  const ytCh = link.match(/youtube\.com\/channel\/([A-Za-z0-9_-]+)/);
  const ytAt = link.match(/youtube\.com\/@([A-Za-z0-9._-]+)/);
  if (bili) mid = bili[1];
  else if (ytCh) {
    mid = ytCh[1];
    platform = "youtube";
  } else if (ytAt) {
    mid = "@" + ytAt[1];
    platform = "youtube";
  } else if (/^\d+$/.test(link)) mid = link;
  else if (/^UC[0-9A-Za-z_-]{22}$/.test(link)) {
    mid = link;
    platform = "youtube";
  } else {
    const mm = link.match(/mid=(\d+)/);
    if (mm) mid = mm[1];
  }
  const snapName = mid ? snap.find((r) => r.mid === mid)?.name || "" : "";
  const name = alias || nameMap[mid] || snapName || mid || raw.slice(0, 24);
  return { raw, name, link, mid, alias, platform };
}

export default function Page() {
  const [token, setToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [ready, setReady] = useState(false);
  const [needAuth, setNeedAuth] = useState(false);

  const [status, setStatus] = useState<any>(null);
  const [history, setHistory] = useState<any[]>([]);
  // 已被外部发布程序标记「已发布」的视频 ID 集合（更新记录里显示【已发布】）
  const [pubMarks, setPubMarks] = useState<Set<string>>(new Set());
  const [logs, setLogs] = useState<any[]>([]);
  const [settings, setSettings] = useState<any>(null);

  const [tab, setTab] = useState<Tab>("list");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  // 「更新记录 / 发布数据」页签右上角手动刷新按钮的进行中状态
  const [refreshing, setRefreshing] = useState(false);
  const [checkingOne, setCheckingOne] = useState("");
  // 设置页刚添加、正在立即检查的那一行（存原始行文本，用于列表里显示「检查中…」）
  const [addingLine, setAddingLine] = useState("");

  const [upText, setUpText] = useState("");
  const [upInput, setUpInput] = useState("");
  const [chText, setChText] = useState("");
  const [failAlert, setFailAlert] = useState(true);
  const [notifyEnabled, setNotifyEnabled] = useState(true);
  const [intervalH, setIntervalH] = useState(5);
  const [cookieInput, setCookieInput] = useState("");
  // AI 标题用的 API Key（写专用，不预填；保存后清空输入框）
  const [aiKeyInput, setAiKeyInput] = useState("");
  // 「编辑标题」弹窗里 AI 生成的结果
  const [aiTitles, setAiTitles] = useState<string[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiErr, setAiErr] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [savedAt, setSavedAt] = useState(0);

  const [qr, setQr] = useState<{ svg: string; key: string } | null>(null);
  const [qrMsg, setQrMsg] = useState("");
  const qrTimer = useRef<any>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  // 更新记录行选中 + 发布数据
  const [sel, setSel] = useState<Set<string>>(new Set());
  // 刚被「保存标题」自动选中的那一行：加个发光闪一下的动画（只影响视觉，不滚动页面）
  const [flashKey, setFlashKey] = useState("");
  const flashTimerRef = useRef<number | null>(null);
  const [published, setPublished] = useState<any>(null);
  // 「发布数据」页手动添加一条视频链接
  const [pubUrlInput, setPubUrlInput] = useState("");
  const [pubTitleInput, setPubTitleInput] = useState("");
  const [addingPub, setAddingPub] = useState(false);
  // 标题编辑对话框
  const [editItem, setEditItem] = useState<any>(null);
  // 同一个「编辑标题」弹窗也用于「发布数据」页：editPubIdx = 正在编辑的行下标
  // （null 表示当前编辑的是「更新记录」的行）
  const [editPubIdx, setEditPubIdx] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  // 打开弹窗时记录的「原始标题」（来自 B站/YouTube 的未修改标题），用于「恢复标题」按钮
  const [editOrig, setEditOrig] = useState("");

  // 单行添加：追加后把多行框滚到底，让用户看到刚加进去的行
  // 设置页监控对象列表：勾选集（key=up_text 的原始行）+ 列表滚动容器
  const [upSel, setUpSel] = useState<Set<string>>(new Set());
  const upListRef = useRef<HTMLDivElement | null>(null);
  const upAddRef = useRef<HTMLInputElement | null>(null);

  // 实时解析出的频道名（mid -> 名称）：新加链接时先显示 ID，抓到名字后立即替换
  const [nameMap, setNameMap] = useState<Record<string, string>>({});
  // 设置页停留时用来定期触发「抓名字重试」的节拍器（自身不参与显示）
  const [nameTick, setNameTick] = useState(0);
  const resolvingRef = useRef<Set<string>>(new Set()); // 正在解析中的 mid，避免重复请求
  const triedRef = useRef<Map<string, number>>(new Map()); // mid -> 上次尝试时间，做重试冷却
  const nameTimer = useRef<any>(null);

  // 自动保存：savedRef 记录「已存到服务端」的表单值，二者不一致且停手 1.2s 就自动提交。
  // settingsLoadedRef 保证首次加载回填不算改动
  const autoTimer = useRef<any>(null);
  const savedRef = useRef({
    up_text: "",
    channels_text: "",
    fail_alert: true,
    interval_hours: 5,
  });
  const settingsLoadedRef = useRef(false);
  // 通知开关是「点一下立即保存」，用一个 ref 标记请求进行中，
  // 避免 30s 自动刷新在这期间用旧值把它盖回去
  const notifyBusyRef = useRef(false);

  // 记录当前 tab：在「设置」页时，自动刷新不得覆盖用户还没保存的编辑
  const tabRef = useRef<Tab>("list");
  useEffect(() => {
    tabRef.current = tab;
  }, [tab]);

  // 组件卸载时清掉二维码轮询，避免后台继续请求
  useEffect(
    () => () => {
      if (qrTimer.current) clearInterval(qrTimer.current);
    },
    []
  );

  const toastTimer = useRef<any>(null);
  const showToast = (m: string) => {
    setToast(m);
    // 先清掉上一条的定时器，否则旧定时器会把新提示提前抹掉
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 2600);
  };

  // 切页签统一滚回页面顶部：内容高度不同会导致切换后停留位置不一致
  const switchTab = (k: Tab) => {
    setTab(k);
    window.scrollTo(0, 0);
  };

  const api = useCallback(
    async (path: string, opts: RequestInit = {}) => {
      const res = await fetch(path, {
        ...opts,
        headers: {
          "Content-Type": "application/json",
          "x-dashboard-token": token,
          ...(opts.headers || {}),
        },
      });
      if (res.status === 401) {
        setNeedAuth(true);
        throw new Error("口令不正确");
      }
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      return j;
    },
    [token]
  );

  const loadAll = useCallback(async () => {
    try {
      const [st, hi, lg, se] = await Promise.all([
        api("/api/status"),
        api("/api/history"),
        api("/api/logs"),
        api("/api/settings"),
      ]);
      setStatus(st);
      setHistory(hi.items || []);
      setPubMarks(new Set<string>(hi.published || []));
      setLogs(lg.items || []);
      setSettings(se);
      // 设置页正在编辑时不回填表单，防止 30s 自动刷新把未保存的修改冲掉
      if (tabRef.current !== "settings") {
        const loaded = {
          up_text: se.up_text || "",
          channels_text: se.channels_text || "",
          fail_alert: se.fail_alert !== false,
          interval_hours: se.interval_hours || 5,
        };
        setUpText(loaded.up_text);
        setChText(loaded.channels_text);
        setFailAlert(loaded.fail_alert);
        setIntervalH(loaded.interval_hours);
        savedRef.current = loaded;
        settingsLoadedRef.current = true;
      }
      // 通知开关是全局即时保存的，不参与上面的「设置页不回填」逻辑；
      // 但请求在途时不用服务端的旧值盖回，免得开关闪一下又跳回去
      if (!notifyBusyRef.current) setNotifyEnabled(se.notify_enabled !== false);
      setNeedAuth(false);
    } catch (e: any) {
      if (e.message !== "口令不正确") showToast("加载失败：" + e.message);
    }
  }, [api]);

  useEffect(() => {
    const t = localStorage.getItem(LS_KEY) || "";
    setToken(t);
    setTokenInput(t);
    setReady(true);
  }, []);

  const saveToken = () => {
    localStorage.setItem(LS_KEY, tokenInput);
    setToken(tokenInput);
    setNeedAuth(false);
    setTimeout(loadAll, 50);
  };

  const doCheck = async () => {
    setBusy(true);
    try {
      const r = await api("/api/check", { method: "POST" });
      if (r.busy) showToast(r.message || "已有检查在进行中");
      else
        showToast(
          `检查完成：${r.succeeded}/${r.total} 成功` +
            (r.newVideos ? `，${r.newVideos} 条新视频` : "") +
            `（${(r.elapsedMs / 1000).toFixed(1)}s）`
        );
      await loadAll();
    } catch (e: any) {
      showToast("检查失败：" + e.message);
    } finally {
      setBusy(false);
    }
  };

  // 单独检查一个 UP（监控列表里的「检查」按钮）
  const checkOne = async (r: any) => {
    const platform = platformOf(r);
    setCheckingOne(`${platform}:${r.mid}`);
    try {
      const res = await api("/api/check-one", {
        method: "POST",
        body: JSON.stringify({ mid: r.mid, platform }),
      });
      if (res.busy) {
        showToast(res.message || "已有检查在进行中");
      } else if (res.outcome === "err") {
        showToast(`检查失败：${res.message || "未知错误"}`);
      } else if (res.outcome === "new") {
        showToast(`★ ${res.name} 有新视频：《${res.title}》${res.newVideos ? "，已推送" : ""}`);
      } else {
        const what: Record<string, string> = {
          ok: "暂无更新（最新：",
          base: "首次检查，基线已建立（最新：",
          silent: "最新视频变为已知视频，已静默更新",
          skip: "返回数据里没有有效视频 ID，已跳过",
        };
        const extra = res.outcome === "ok" || res.outcome === "base" ? `《${res.title}》）` : "";
        showToast(`${res.name}：${what[res.outcome] || "检查完成"}${extra}`);
      }
      await loadAll();
    } catch (e: any) {
      showToast("检查失败：" + e.message);
    } finally {
      setCheckingOne("");
    }
  };

  // 测试推送：**先把当前编辑落库**再发测试消息。
  // 设置页有 1.2 秒防抖自动保存，刚粘完通道就点「测试推送」的话，
  // 服务端读到的还是上一次的通道配置，会测出「发送失败」这种假故障。
  const testPush = async () => {
    setBusy(true);
    try {
      if (settingsLoadedRef.current) {
        const s = savedRef.current;
        const dirty =
          upText !== s.up_text ||
          chText !== s.channels_text ||
          failAlert !== s.fail_alert ||
          (Number(intervalH) || 5) !== s.interval_hours ||
          !!cookieInput.trim();
        if (dirty) await saveSettings("auto");
      }
      const r = await api("/api/test-push", { method: "POST" });
      const errs: string[] = r.errors || [];
      if (r.sent && errs.length === 0) {
        showToast(`已发送到 ${r.sent} 个通道`);
      } else if (r.sent) {
        showToast(`已发送到 ${r.sent} 个通道，${errs.length} 个失败：${errs[0]}`);
      } else {
        showToast("发送失败：" + (errs[0] || "没有配置可用的推送通道"));
      }
    } catch (e: any) {
      showToast("推送失败：" + e.message);
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = async (mode: "manual" | "auto" = "manual") => {
    const body: any = {
      up_text: upText,
      channels_text: chText,
      fail_alert: failAlert,
      interval_hours: Number(intervalH) || 5,
    };
    const hasCookie = !!cookieInput.trim();
    // Cookie 服务端是合并语义（新值覆盖同名键），粘贴完停手提交也安全
    if (hasCookie) body.cookie = cookieInput.trim();
    const hasAiKey = !!aiKeyInput.trim();
    // AI Key 是一整串 token，服务端直接覆盖（不合并）
    if (hasAiKey) body.ai_key = aiKeyInput.trim();
    if (mode === "manual") {
      setSaveState("idle");
      setBusy(true);
      if (autoTimer.current) clearTimeout(autoTimer.current);
    } else {
      setSaveState("saving");
    }
    try {
      const r = await api("/api/settings", { method: "PUT", body: JSON.stringify(body) });
      const bad: string[] = [
        ...(r?.warnings?.unparsed_ups || []),
        ...(r?.warnings?.unparsed_channels || []),
      ];
      setWarnings(bad);
      savedRef.current = body;
      if (hasCookie) setCookieInput("");
      if (hasAiKey) setAiKeyInput("");
      if (mode === "manual") {
        showToast(bad.length ? `已保存，但有 ${bad.length} 行没识别出来` : "设置已保存");
        await loadAll();
      } else {
        setSaveState("saved");
        setSavedAt(Date.now());
        if (hasCookie || hasAiKey) loadAll(); // 刷新 Cookie / AI Key 的打码显示
      }
    } catch (e: any) {
      if (mode === "manual") showToast("保存失败：" + e.message);
      else setSaveState("error");
    } finally {
      if (mode === "manual") setBusy(false);
    }
  };

  // 「消息通知」开关：点一下立即保存（不等自动保存的防抖），失败回滚
  const toggleNotify = async (next: boolean) => {
    setNotifyEnabled(next);
    notifyBusyRef.current = true;
    try {
      await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ notify_enabled: next }),
      });
      showToast(next ? "已开启消息通知" : "已关闭消息通知，更新仍会记录");
    } catch (e: any) {
      setNotifyEnabled(!next);
      showToast("切换失败：" + e.message);
    } finally {
      notifyBusyRef.current = false;
    }
  };

  // 表单值与「已保存值」不一致时，停手 1.2 秒自动提交；一致（含刚回填/刚保存完）不发请求
  useEffect(() => {
    if (!settingsLoadedRef.current) return;
    const s = savedRef.current;
    const same =
      upText === s.up_text &&
      chText === s.channels_text &&
      failAlert === s.fail_alert &&
      (Number(intervalH) || 5) === s.interval_hours &&
      !cookieInput.trim() &&
      !aiKeyInput.trim();
    if (same) return;
    if (autoTimer.current) clearTimeout(autoTimer.current);
    autoTimer.current = setTimeout(() => saveSettings("auto"), 1200);
    return () => clearTimeout(autoTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upText, chText, failAlert, intervalH, cookieInput, aiKeyInput]);

  // 单行框的「添加」：把链接追加到列表末尾 → **立即落库** → **马上检查该频道的最新视频**。
  // 已存在的链接不重复添加，只弹提示（输入框保留，方便修改后再加）
  const addUp = async () => {
    const line = upInput.trim();
    if (!line || addingLine) return;
    if (upLineExists(line, upText)) {
      showToast("这个链接已经在监控列表里了，不用重复添加");
      return;
    }
    const nextText = upText.trim() ? upText.replace(/\s+$/, "") + "\n" + line : line;
    setUpText(nextText);
    setUpInput("");
    requestAnimationFrame(() => {
      if (upListRef.current) upListRef.current.scrollTop = upListRef.current.scrollHeight;
      upAddRef.current?.focus();
    });

    setAddingLine(line);
    try {
      // 1) 先立即保存：新链接必须已进入监控列表，否则「检查」会因找不到该 UP 而报错
      const body = {
        up_text: nextText,
        channels_text: chText,
        fail_alert: failAlert,
        interval_hours: Number(intervalH) || 5,
      };
      const saved = await api("/api/settings", { method: "PUT", body: JSON.stringify(body) });
      savedRef.current = {
        up_text: body.up_text,
        channels_text: body.channels_text,
        fail_alert: body.fail_alert,
        interval_hours: body.interval_hours,
      };
      // 已经手动存过了，取消防抖自动保存，避免重复请求
      if (autoTimer.current) clearTimeout(autoTimer.current);
      setWarnings([
        ...(saved?.warnings?.unparsed_ups || []),
        ...(saved?.warnings?.unparsed_channels || []),
      ]);

      // 2) 马上检查这个频道（传原始链接，服务端负责展开 b23.tv 短链 / YouTube @handle）。
      //    fresh: true = 强制把「当前最新视频」记为一次更新，让它出现在更新记录里
      showToast("已添加，正在检查该频道的最新视频…");
      const r = await api("/api/check-one", {
        method: "POST",
        body: JSON.stringify({ link: line, fresh: true }),
      });
      if (r.busy) showToast("已添加。另一次检查正在进行中，稍后会自动记录它的最新视频");
      else if (r.outcome === "err" || r.outcome === "skip")
        showToast(`已添加，但没取到有效视频：${r.message || "数据里没有有效视频 ID"}`);
      else showToast(`已添加：${r.name} 最新《${r.title}》，已记入更新记录`);
    } catch (e: any) {
      showToast("已添加，但检查失败：" + e.message);
    } finally {
      setAddingLine("");
      await loadAll();
    }
  };

  // 设置页列表的行点选
  const toggleUpSel = (raw: string) => {
    setUpSel((prev) => {
      const next = new Set(prev);
      if (next.has(raw)) next.delete(raw);
      else next.add(raw);
      return next;
    });
  };

  // 删除勾选的监控对象：从 up_text 移除对应行，落库交给自动保存
  const deleteSelectedUps = () => {
    const n = upSel.size;
    if (!n) return;
    if (!confirm(`确定删除选中的 ${n} 个监控对象？保存后不再检查它们`)) return;
    setUpText(
      upText
        .split("\n")
        .filter((l) => l.trim() && !upSel.has(l.trim()))
        .join("\n")
    );
    setUpSel(new Set());
    showToast(`已删除 ${n} 个监控对象，自动保存中`);
  };

  const clearCookie = async () => {
    if (!confirm("确定要清除已保存的 Cookie 吗？清除后风控概率会明显上升。")) return;
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ cookie: "" }) });
    showToast("Cookie 已清除");
    await loadAll();
  };

  const clearAiKey = async () => {
    if (!confirm("确定要清除已保存的 AI Key 吗？清除后「AI标题」按钮将不可用。")) return;
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ ai_key: "" }) });
    showToast("AI Key 已清除");
    await loadAll();
  };

  // 清空选中的更新记录行（不再整表清空）；清掉的行若已在发布数据里，服务端会一并移除
  const clearSelected = async () => {
    if (!selectedHistory.length) return;
    if (
      !confirm(
        `确定清空选中的 ${selectedHistory.length} 条更新记录？（发布数据里相同的内容会一并移除）`
      )
    )
      return;
    const r = await api("/api/history", {
      method: "DELETE",
      body: JSON.stringify({ keys: selectedHistory.map(histKey) }),
    });
    setSel(new Set());
    showToast(
      `已清空 ${r.removed ?? selectedHistory.length} 条选中记录` +
        (r.pruned ? `，发布数据同步移除 ${r.pruned} 条` : "")
    );
    await Promise.all([loadAll(), loadPublished()]);
  };

  // 「编辑标题」弹窗里的原始标题（「AI标题」在输入框为空时拿它当素材）
  const editOriginalTitle = editOrig.trim();

  // 关闭「编辑标题」弹窗
  const closeEdit = () => {
    setEditItem(null);
    setEditPubIdx(null);
    setEditText("");
    setEditOrig("");
    setAiTitles([]);
    setAiErr("");
    setAiBusy(false);
  };

  // 「AI标题」：拿当前输入框（为空则用原标题）去让 AI 改写，返回 5 条候选
  const aiTitle = async () => {
    const src = (editText || "").trim() || editOriginalTitle.trim();
    if (!src) {
      showToast("先填一个标题再让 AI 改写");
      return;
    }
    setAiBusy(true);
    setAiErr("");
    setAiTitles([]);
    try {
      const r = await api("/api/ai-title", {
        method: "POST",
        body: JSON.stringify({ title: src }),
      });
      const list: string[] = Array.isArray(r?.titles) ? r.titles : [];
      setAiTitles(list);
      if (!list.length) setAiErr("AI 没有返回可用标题，再点一次试试");
    } catch (e: any) {
      setAiErr(String(e?.message || e || "AI 生成失败"));
    } finally {
      setAiBusy(false);
    }
  };

  // 「恢复标题」：把输入框还原成原始标题（来自 B站/YouTube 的未修改标题）
  const restoreTitle = () => {
    const orig = editOrig.trim();
    if (!orig) {
      showToast("这条没有可恢复的原始标题");
      return;
    }
    if (editText.trim() === orig) {
      showToast("当前已经是原始标题了");
      return;
    }
    setEditText(orig);
    setAiTitles([]);
    setAiErr("");
    showToast("已换回原始标题，点「保存」生效");
  };

  // 保存标题后自动选中对应视频行，方便接着点「发布」。
  // 只做「加选」+ 该行闪一下发光，不切换页签、不滚动页面、不影响其它已选行。
  const selectAfterSave = (k: string) => {
    if (!k) return;
    setSel((prev) => {
      if (prev.has(k)) return prev;
      const next = new Set(prev);
      next.add(k);
      return next;
    });
    // 发光特效：先清空再下一帧加回，保证连续保存同一行也能重新播放
    setFlashKey("");
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
    requestAnimationFrame(() => setFlashKey(k));
    flashTimerRef.current = window.setTimeout(() => setFlashKey(""), 1300);
  };

  // 保存人工修改的标题。
  // - 从「更新记录」进来：写 title_edit，服务端会同步更新发布数据里的同一条
  // - 从「发布数据」进来：优先复用上面的接口（这样两处都会同步）；
  //   手动添加、更新记录里找不到对应的条目，就直接改发布数据本身
  const saveEditTitle = async () => {
    // 空值 = 还原原标题（仅「更新记录」路径支持；服务端会把 title_edit 删掉并同步发布数据）
    const t = editText.replace(/\s+/g, " ").trim();
    setBusy(true);
    try {
      if (editPubIdx !== null) {
        const list = published?.videos || [];
        const v = list[editPubIdx];
        if (!v) throw new Error("该行已不存在，请刷新页面");
        const vid = videoIdOf(v.url);
        const h = vid ? history.find((x) => x.bvid === vid) : null;
        if (h) {
          const r = await api("/api/history", {
            method: "POST",
            body: JSON.stringify({ key: histKey(h), title: t }),
          });
          selectAfterSave(histKey(h));
          showToast(r.synced ? "标题已保存，两处已同步" : "标题已保存");
        } else {
          if (!t) {
            showToast("这条在更新记录里没有对应记录，标题不能留空");
            return;
          }
          const videos = list.map((x: any, i: number) =>
            i === editPubIdx ? { ...x, title: t } : x
          );
          await api("/api/published", {
            method: "POST",
            body: JSON.stringify({ videos }),
          });
          showToast("标题已保存");
        }
        closeEdit();
        await Promise.all([loadAll(), loadPublished()]);
      } else {
        const r = await api("/api/history", {
          method: "POST",
          body: JSON.stringify({ key: histKey(editItem), title: t }),
        });
        selectAfterSave(histKey(editItem));
        closeEdit();
        showToast(r.synced ? "标题已保存，发布数据已同步" : "标题已保存");
        await loadAll();
      }
    } catch (e: any) {
      showToast("保存失败：" + e.message);
    } finally {
      setBusy(false);
    }
  };

  // ---------- 更新记录选中 / 发布 ----------
  const toggleSel = (h: any) => {
    const k = histKey(h);
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  const loadPublished = useCallback(async () => {
    try {
      const r = await api("/api/published");
      // GET 返回的就是数据本身（外链看到的也是这份 JSON）；POST 才包 {ok, data}
      setPublished(r && Array.isArray((r as any).videos) ? r : null);
    } catch {
      /* 公开接口读取失败就当还没有发布过 */
    }
  }, [api]);

  // 手动刷新「发布数据」页签：重新拉一份发布数据（外部程序发布完成后的回执也能立刻看到）
  const refreshPublished = async () => {
    setRefreshing(true);
    try {
      await loadPublished();
      showToast("发布数据已刷新");
    } finally {
      setRefreshing(false);
    }
  };

  // 手动刷新「更新记录」页签：同时刷新更新记录（含状态/日志）与发布标记，保证高亮与【已发布】都是最新的
  const refreshHistory = async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadAll(), loadPublished()]);
      showToast("更新记录已刷新");
    } finally {
      setRefreshing(false);
    }
  };

  // 进入「发布数据」或「更新记录」页签时拉一次已发布数据（后者要用它高亮已发布的行）
  useEffect(() => {
    if (tab === "published" || tab === "history") loadPublished();
  }, [tab, loadPublished]);

  // 已发布数据加载后，把对应的更新记录行并入点选集（高亮=选中，可直接点掉再重新发布）。
  // 同一份发布数据（按 updatedAt）只合并一次，用户主动点掉的行不会被加回来；
  // 页面刷新或发布数据更新（updatedAt 变化）时才重新合并
  const seededPubRef = useRef("");
  // 记录上一次见到的发布数据状态，用于识别外部软件的「发布完成」回执
  const prevPubRef = useRef<{ ts: string; count: number } | null>(null);
  useEffect(() => {
    if (!published) return;
    const prev = prevPubRef.current;
    prevPubRef.current = { ts: published.updatedAt, count: published.count };
    // 外部软件回执（done 标记）且此前有未发布内容：清空选中并提示重新选择
    if (published.done && prev && prev.count > 0) {
      setSel(new Set());
      showToast("发布已完成：发布数据与选中已清空，请重新选择视频");
    }
    if (seededPubRef.current === published.updatedAt) return;
    seededPubRef.current = published.updatedAt;
    if (!published.videos.length || !history.length) return;
    setSel((prevSel) => {
      const next = new Set(prevSel);
      for (const v of published.videos as any[]) {
        // 发布数据里存的是「发布时用的标题」（可能被人工改过），比较时要用 title_edit 兜底
        const h = history.find(
          (x) => x.ts === v.time && (x.title_edit || x.title) === v.title
        );
        if (h) next.add(histKey(h));
      }
      return next;
    });
  }, [published, history]);

  // 30s 自动刷新；更新记录/发布数据页签顺带刷新发布数据——
  // 外部软件调「发布完成」回执后，正在看面板的页面 30 秒内清空选中并提示
  useEffect(() => {
    if (!ready) return;
    loadAll();
    // 检查进行中时 15 秒轮询（逐个落库的结果能更快上屏），平时 30 秒
    const pollMs = status?.checking ? 15000 : 30000;
    const iv = setInterval(() => {
      if (tab !== "settings") {
        loadAll();
        if (tab === "history" || tab === "published") loadPublished();
      }
    }, pollMs);
    return () => clearInterval(iv);
  }, [ready, loadAll, loadPublished, tab, status?.checking]);

  const publishSelected = async () => {
    if (!selectedHistory.length) return;
    setBusy(true);
    try {
      const videos = selectedHistory.map((h) => ({
        time: h.ts,
        up: h.name,
        title: h.title_edit || h.title,
        url: h.url || (h.bvid ? `https://www.bilibili.com/video/${h.bvid}` : ""),
        duration: h.duration || 0,
      }));
      const r = await api("/api/published", {
        method: "POST",
        body: JSON.stringify({ videos }),
      });
      setPublished(r.data);
      showToast(`已发布 ${videos.length} 条，可在「发布数据」页查看`);
    } catch (e: any) {
      showToast("发布失败：" + e.message);
    } finally {
      setBusy(false);
    }
  };

  // 「发布数据」页：手动添加一条视频链接（服务端解析链接、自动抓标题）
  const addPublishedByUrl = async () => {
    const url = pubUrlInput.trim();
    if (!url || addingPub) return;
    setAddingPub(true);
    try {
      const r = await api("/api/published/add", {
        method: "POST",
        body: JSON.stringify({ url, title: pubTitleInput.trim() }),
      });
      if (r.duplicate) {
        showToast("这条视频已经在发布数据里了，不用重复添加");
      } else {
        setPubUrlInput("");
        setPubTitleInput("");
        if (r.video?.title) showToast(`已添加：${r.video.title}`);
        else showToast("已添加，但没抓到标题（发布时会显示「未命名视频」，可在标题框手填后再加）");
      }
      await loadPublished();
    } catch (e: any) {
      showToast("添加失败：" + e.message);
    } finally {
      setAddingPub(false);
    }
  };

  // 「发布数据」页：移除某一条（整份覆盖回写）
  const removePublishedAt = async (idx: number) => {
    const list = published?.videos || [];
    if (!list[idx]) return;
    if (!confirm(`确定从发布数据里移除这条？\n${list[idx].title || list[idx].url || ""}`)) return;
    setBusy(true);
    try {
      const videos = list.filter((_: any, i: number) => i !== idx);
      const r = await api("/api/published", {
        method: "POST",
        body: JSON.stringify({ videos }),
      });
      setPublished(r.data);
      showToast("已移除");
      await loadPublished();
    } catch (e: any) {
      showToast("移除失败：" + e.message);
    } finally {
      setBusy(false);
    }
  };

  const copyJsonUrl = async () => {
    if (!jsonUrl) return;
    try {
      await navigator.clipboard.writeText(jsonUrl);
      showToast("链接已复制");
    } catch {
      showToast(jsonUrl);
    }
  };

  const clearLogs = async () => {
    if (!confirm("确定清空运行日志？")) return;
    await api("/api/logs", { method: "DELETE" });
    showToast("日志已清空");
    await loadAll();
  };

  // ---------- 扫码登录 ----------
  const startQr = async () => {
    setQrMsg("正在获取二维码…");
    try {
      const r = await api("/api/login/qr", { method: "POST" });
      setQr({ svg: r.svg, key: r.qrcode_key });
      setQrMsg("请用 B站手机 App 扫码");
      pollQr(r.qrcode_key);
    } catch (e: any) {
      setQrMsg("获取二维码失败：" + e.message);
    }
  };

  const pollQr = (key: string) => {
    if (qrTimer.current) clearInterval(qrTimer.current);
    qrTimer.current = setInterval(async () => {
      try {
        const r = await api("/api/login/poll?key=" + encodeURIComponent(key));
        if (r.code === 0) {
          clearInterval(qrTimer.current);
          if (!r.cookie) {
            // 服务端已有同类防御，这里再兜一层：绝不能拿空串覆盖已存的 Cookie
            setQrMsg("登录成功但未取到 Cookie，请重新扫码或手动粘贴 Cookie");
            return;
          }
          await api("/api/settings", {
            method: "PUT",
            body: JSON.stringify({ cookie: r.cookie }),
          });
          setQrMsg("登录成功，Cookie 已合并保存！");
          setTimeout(() => {
            setQr(null);
            loadAll();
          }, 1200);
        } else if (r.code === 86090) setQrMsg("已扫码，请在手机上确认");
        else if (r.code === 86038) {
          clearInterval(qrTimer.current);
          setQrMsg("二维码已过期，请重新获取");
        } else setQrMsg("等待扫码…");
      } catch {
        /* 忽略瞬时错误，继续轮询 */
      }
    }, 2000);
  };

  const closeQr = () => {
    if (qrTimer.current) clearInterval(qrTimer.current);
    setQr(null);
    setQrMsg("");
  };

  // ---------- 渲染 ----------
  const rt = status?.runtime || {};
  const snap: any[] = status?.snapshot || [];
  const intervalHours = status?.settings?.intervalHours || 5;
  // 最近一次发布结果（外部发布程序回传，见 /api/published/done 与 /api/published/report）
  const pubRes: any = status?.publishResult || null;

  // 「已选中」= 点选集；已发布的行在 published 加载后由合并逻辑并入 sel（高亮=选中，可随时点掉）
  const selectedHistory = history.filter((h) => sel.has(histKey(h)));

  // 设置页监控对象列表：up_text 每行解析成 名称+链接
  // （名称优先级：备注名 > 实时解析的名字 > 快照里的频道名 > mid）
  const upEntries = useMemo(
    () =>
      upText
        .split("\n")
        .map((l) => parseUpLine(l, snap, nameMap))
        .filter(Boolean) as UpListEntry[],
    [upText, snap, nameMap]
  );

  // 设置页停留时的重试节拍：每 NAME_RETRY_TICK_MS 触发一次下面的解析 effect。
  // （顶栏那个 30s 自动刷新在设置页是跳过的，所以名字解析需要自己的节拍器，
  //   否则抓失败的行在你停在设置页期间永远不会自己重试。）
  useEffect(() => {
    if (tab !== "settings") return;
    const iv = setInterval(() => setNameTick((n) => n + 1), NAME_RETRY_TICK_MS);
    return () => clearInterval(iv);
  }, [tab]);

  // 设置页：对「没有备注名、快照里也没有名字」的监控对象实时解析频道名。
  // 抓到就立即替换显示；抓不到先显示频道 ID（mid），之后按节拍自动重试直到抓到。
  useEffect(() => {
    if (tab !== "settings" || !upEntries.length) return;
    const now = Date.now();
    const targets = upEntries.filter(
      (u) =>
        u.mid &&
        !u.alias &&
        !nameMap[u.mid] &&
        !snap.some((r: any) => r.mid === u.mid && r.name) &&
        !resolvingRef.current.has(u.mid) &&
        now - (triedRef.current.get(u.mid) || 0) > NAME_RETRY_COOLDOWN_MS // 冷却期内不重复抓
    );
    if (!targets.length) return;
    if (nameTimer.current) clearTimeout(nameTimer.current);
    nameTimer.current = setTimeout(() => {
      // 去重后一次性提交（连续添加多行时合并成一个请求）
      const uniq = new Map<string, { mid: string; platform: string }>();
      for (const u of targets) uniq.set(u.mid, { mid: u.mid, platform: u.platform });
      const entries = Array.from(uniq.values());
      const mids = entries.map((e) => e.mid);
      const stamp = Date.now();
      for (const mid of mids) {
        resolvingRef.current.add(mid);
        triedRef.current.set(mid, stamp);
      }
      api("/api/resolve-name", { method: "POST", body: JSON.stringify({ entries }) })
        .then((r) => {
          if (r?.names && Object.keys(r.names).length)
            setNameMap((prev) => ({ ...prev, ...r.names }));
        })
        .catch(() => {
          /* 抓不到就继续显示 ID，下次刷新再试 */
        })
        .finally(() => {
          for (const mid of mids) resolvingRef.current.delete(mid);
        });
    }, 400);
    return () => {
      if (nameTimer.current) clearTimeout(nameTimer.current);
    };
  }, [tab, upEntries, nameMap, snap, api, nameTick]);
  const jsonUrl =
    typeof window === "undefined" ? "" : `${window.location.origin}/api/published`;

  // 敏感输入框用哪种 type（见 secretInputType：伪装密码框，避免浏览器弹「保存密码」）
  const secretType = secretInputType();

  const statusText =
    rt.last_status === "ok"
      ? "正常"
      : rt.last_status === "partial"
        ? "部分失败"
        : rt.last_status === "fail"
          ? "全部失败"
          : "尚未运行";
  const statusCls =
    rt.last_status === "ok"
      ? "ok"
      : rt.last_status === "partial"
        ? "warn"
        : rt.last_status === "fail"
          ? "err"
          : "";

  if (!ready) return <div className="wrap muted">加载中…</div>;

  return (
    <div className="wrap">
      <div className="top">
        <div className="logo">B</div>
        <div>
          <h1>B站更新监控</h1>
          <p className="sub">
            每 {intervalHours} 小时检查一次 · 多通道推送 · Vercel Serverless
          </p>
        </div>
        <div className="spacer" />
        {saveState === "saving" && (
          <span className="muted" style={{ fontSize: 12.5 }}>自动保存中…</span>
        )}
        {saveState === "saved" && (
          <span style={{ color: "var(--ok)", fontSize: 12.5 }}>
            已自动保存 {new Date(savedAt).toTimeString().slice(0, 5)}
          </span>
        )}
        {saveState === "error" && (
          <span style={{ color: "var(--err)", fontSize: 12.5 }}>
            自动保存失败，点「保存设置」重试
          </span>
        )}
        <button
          className="btn"
          onClick={() => saveSettings("manual")}
          disabled={busy || saveState === "saving"}
        >
          保存设置
        </button>
        <label
          className="switch"
          title={
            notifyEnabled
              ? "有更新时推送到已配置的通道（手机消息）"
              : "已关闭：检测到更新也不再推送消息，但更新记录照常保留"
          }
        >
          <input
            type="checkbox"
            checked={notifyEnabled}
            onChange={(e) => toggleNotify(e.target.checked)}
          />
          <span className="track">
            <span className="thumb" />
          </span>
          <span className="lab">消息通知</span>
        </label>
        <button className="btn primary" onClick={doCheck} disabled={busy || status?.checking}>
          {status?.checking ? "检查中…" : busy ? "处理中…" : "立即检查"}
        </button>
      </div>

      {status?.storage === "memory" && (
        <div className="card" style={{ borderColor: "rgba(247,201,72,0.4)" }}>
          <b style={{ color: "var(--warn)" }}>⚠ 未配置外部存储</b>
          <p className="hint" style={{ marginTop: 6 }}>
            当前用的是进程内内存，Serverless 每次调用都是新进程，
            <b>状态、历史、日志都会丢</b>，也无法判断是否已推送过。
            请在 Vercel 集成 Upstash Redis，并设置
            <code className="k">UPSTASH_REDIS_REST_URL</code> /
            <code className="k">UPSTASH_REDIS_REST_TOKEN</code>。
          </p>
        </div>
      )}

      <div className="badges">
        <div className="badge">
          <div className="k">上次检查</div>
          <div className="v" style={{ fontSize: 14 }}>{fmtTime(rt.last_run)}</div>
        </div>
        <div className="badge">
          <div className="k">上次结果</div>
          <div className={`v ${statusCls}`} style={{ fontSize: 14 }}>{statusText}</div>
        </div>
        <div className="badge">
          <div className="k">成功 / 总数</div>
          <div className="v">
            {rt.last_total ? `${rt.last_ok} / ${rt.last_total}` : "—"}
          </div>
        </div>
        <div className="badge">
          <div className="k">连续失败</div>
          <div className={`v ${rt.fail_streak > 0 ? "err" : "ok"}`}>{rt.fail_streak || 0} 轮</div>
        </div>
        <div className="badge">
          <div className="k">监控 UP 主</div>
          <div className="v">{status?.settings?.upCount ?? 0}</div>
        </div>
        <div className="badge">
          <div className="k">存储</div>
          <div className={`v ${status?.storage === "redis" ? "ok" : "warn"}`} style={{ fontSize: 14 }}>
            {status?.storage === "redis" ? "Redis" : "内存(临时)"}
          </div>
        </div>
        {/* 最近一次发布结果：外部发布程序发布完回传（全部成功走 done，有失败走 report） */}
        <div className="badge" style={{ minWidth: 128 }}>
          <div className="k">最近发布</div>
          {pubRes ? (
            <>
              <div className="v" style={{ fontSize: 14 }} title={`完成时间：${pubRes.atText}`}>
                {pubRes.atText}
              </div>
              <div className="sub">
                <span style={{ color: "var(--ok)" }}>成功 {pubRes.ok}</span>
                <span className="sep">·</span>
                <span style={{ color: pubRes.fail > 0 ? "var(--err)" : "var(--muted)" }}>
                  失败 {pubRes.fail}
                </span>
              </div>
            </>
          ) : (
            <div className="v muted" style={{ fontSize: 14 }}>暂无</div>
          )}
        </div>
      </div>

      <div className="tabs">
        {(
          [
            ["list", "监控列表"],
            ["history", `更新记录${history.length ? `(${history.length})` : ""}`],
            ["published", `发布数据${published?.count ? `(${published.count})` : ""}`],
            ["logs", "运行日志"],
            ["settings", "设置"],
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            className={`tab ${tab === k ? "active" : ""}`}
            onClick={() => switchTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "list" && (
        <div className="card">
          {status?.checking && (
            <div
              className="hint"
              style={{
                marginBottom: 10,
                padding: "6px 10px",
                border: "1px solid rgba(251,114,153,0.35)",
                borderRadius: 8,
                background: "var(--accent-dim)",
              }}
            >
              ⏳ 一轮检查正在进行中：已查完的 UP 会陆续更新显示，未查到的保持上轮结果。
            </div>
          )}
          {snap.length === 0 ? (
            <div className="empty">还没有数据。点右上角「立即检查」跑一轮看看。</div>
          ) : (
            <div className="tbl-scroll">
              <table className="list-tbl">
              <thead>
                <tr>
                  <th>序号</th>
                  <th>平台</th>
                  <th>UP 主 / 频道</th>
                  <th>最新视频</th>
                  <th>状态</th>
                  <th>检查时间</th>
                </tr>
              </thead>
              <tbody>
                {snap.map((r, i) => {
                  const meta = [fmtPubDate(r.pub_ts), fmtDur(r.duration)]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <tr key={i} className={r.state === "new" ? "is-new" : ""}>
                      <td className="muted" style={{ whiteSpace: "nowrap" }}>{i + 1}</td>
                      <td>
                        {platformOf(r) === "youtube" ? (
                          <span className="p-tag p-yt">YouTube</span>
                        ) : (
                          <span className="p-tag p-bili">B站</span>
                        )}
                      </td>
                      <td className="t-name">
                        <button
                          className="btn ghost"
                          style={{ padding: "2px 8px", marginRight: 6, fontSize: 12 }}
                          disabled={!!checkingOne}
                          onClick={() => checkOne(r)}
                        >
                          {checkingOne === `${platformOf(r)}:${r.mid}` ? "检查中…" : "检查"}
                        </button>
                        <a href={homeOf(r)} target="_blank" rel="noreferrer">
                          {r.name}
                        </a>
                      </td>
                      <td className="t-title">
                        <span>
                          {/* 时长不属于链接：只有标题可点 */}
                          {meta ? <span className="dur">{`【${meta}】`}</span> : null}
                          {r.bvid || r.url ? (
                            <a
                              href={r.url || `https://www.bilibili.com/video/${r.bvid}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {r.title}
                            </a>
                          ) : (
                            r.title
                          )}
                        </span>
                      </td>
                      <td>
                        {r.state === "ok" && <span className="s-ok">● 正常</span>}
                        {r.state === "new" && <span className="s-new">★ 有新视频</span>}
                        {r.state === "err" && <span className="s-err">● 失败</span>}
                        {r.state === "wait" && <span className="s-wait">● 等待中</span>}
                      </td>
                      <td className="muted">{r.when}</td>
                    </tr>
                  );
                })}
              </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "history" && (
        <div className="card">
          <div className="row" style={{ marginBottom: 12 }}>
            <span className="muted">
              最近检测到的更新（最多 200 条）
              {selectedHistory.length > 0 && (
                <span style={{ color: "var(--accent)", marginLeft: 8 }}>
                  已选 {selectedHistory.length} 条
                </span>
              )}
            </span>
            <div className="spacer" />
            <button
              className="btn primary"
              onClick={publishSelected}
              disabled={busy || !selectedHistory.length}
              title={selectedHistory.length ? "" : "先点选下面的视频行"}
            >
              发布
            </button>
            <button
              className="btn ghost"
              onClick={clearSelected}
              disabled={busy || !selectedHistory.length}
              title={selectedHistory.length ? "" : "先点选下面的视频行"}
            >
              清空选中
            </button>
            <button
              className="btn ghost"
              onClick={refreshHistory}
              disabled={refreshing}
              title="重新拉取更新记录与发布标记"
            >
              {refreshing ? "刷新中…" : "刷新"}
            </button>
          </div>
          {history.length === 0 ? (
            <div className="empty">还没有检测到更新。</div>
          ) : (
            <div className="tbl-scroll">
              <table className="hist-tbl">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>UP 主</th>
                  <th>发布</th>
                  <th>视频</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => {
                  const k = histKey(h);
                  const dur = fmtDur(h.duration);
                  // 标题超 30 字时，「编辑」按钮文字改成「超长编辑」（只改文字，不改颜色）
                  const shownTitle = h.title_edit || h.title || "";
                  const longTitle = Array.from(shownTitle).length > 30;
                  return (
                    <tr
                      key={k}
                      className={
                        (sel.has(k) ? "row-sel" : "") +
                        (flashKey === k ? " row-flash" : "")
                      }
                      onClick={() => toggleSel(h)}
                    >
                      <td className="muted" style={{ whiteSpace: "nowrap" }}>{h.ts}</td>
                      <td>{h.name}</td>
                      <td className="pub">
                        {h.bvid && pubMarks.has(h.bvid) ? (
                          <span className="s-pub">【已发布】</span>
                        ) : null}
                      </td>
                      <td className="t-title">
                        <span>
                          {/* 时长不属于链接：只有标题可点 */}
                          {dur ? <span className="dur">{`【${dur}】`}</span> : null}
                          <a
                            href={h.url || `https://www.bilibili.com/video/${h.bvid}`}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {h.title_edit || h.title}
                          </a>
                        </span>
                      </td>
                      <td className="op">
                        <button
                          className="btn ghost"
                          style={{ padding: "2px 8px", fontSize: 12 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setAiTitles([]);
                            setAiErr("");
                            setEditItem(h);
                            setEditOrig(h.title || "");
                            setEditText(h.title_edit || h.title);
                          }}
                        >
                          {longTitle ? "超长编辑" : "编辑"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "published" && (
        <div className="card">
          <div className="row" style={{ marginBottom: 12 }}>
            <span className="muted">
              发布数据（{published?.count ?? 0} 条，更新于 {published?.updatedAt || "—"}）
            </span>
            <div className="spacer" />
            {jsonUrl && (
              <a href={jsonUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12.5 }}>
                {jsonUrl}
              </a>
            )}
            <button className="btn ghost" onClick={copyJsonUrl}>复制链接</button>
            <button
              className="btn ghost"
              onClick={refreshPublished}
              disabled={refreshing}
              title="重新拉取发布数据"
            >
              {refreshing ? "刷新中…" : "刷新"}
            </button>
          </div>

          {/* 自定义添加：单独加一条视频链接，排队等待外部发布程序发布 */}
          <div className="row" style={{ marginBottom: 14 }}>
            <input
              className="f"
              style={{ flex: "1 1 240px", width: "auto" }}
              value={pubUrlInput}
              onChange={(e) => setPubUrlInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addPublishedByUrl()}
              placeholder="粘贴视频链接，手动加一条等待发布（B站 / BV号 / b23.tv 短链 / YouTube）"
            />
            <input
              className="f"
              style={{ flex: "0 1 190px", width: "auto" }}
              value={pubTitleInput}
              onChange={(e) => setPubTitleInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addPublishedByUrl()}
              placeholder="标题（可选，留空自动获取）"
            />
            <button
              className="btn"
              onClick={addPublishedByUrl}
              disabled={busy || addingPub || !pubUrlInput.trim()}
            >
              {addingPub ? "添加中…" : "添加"}
            </button>
          </div>

          {!published || !published.count ? (
            <div className="empty">
              还没有发布数据。去「更新记录」点选视频行点「发布」，或在上面粘贴一条视频链接手动添加。
            </div>
          ) : (
            <>
              <div className="tbl-scroll">
                <table className="pub-tbl">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>UP 主</th>
                    <th>视频</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {published.videos.map((v: any, i: number) => {
                    const dur = fmtDur(v.duration);
                    return (
                      <tr key={i}>
                        <td className="muted" style={{ whiteSpace: "nowrap" }}>{v.time}</td>
                        <td>{v.up}</td>
                        <td className="t-title">
                          <span>
                            {/* 时长不属于链接：只有标题可点 */}
                            {dur ? <span className="dur">{`【${dur}】`}</span> : null}
                            {v.url ? (
                              <a href={v.url} target="_blank" rel="noreferrer">
                                {v.title}
                              </a>
                            ) : (
                              v.title
                            )}
                          </span>
                        </td>
                        <td className="op">
                          <button
                            className="btn ghost"
                            style={{ padding: "2px 8px", fontSize: 12 }}
                            disabled={busy}
                            onClick={() => removePublishedAt(i)}
                          >
                            移除
                          </button>
                          <button
                            className="btn ghost"
                            style={{ padding: "2px 8px", fontSize: 12, marginLeft: 6 }}
                            onClick={() => {
                              setAiTitles([]);
                              setAiErr("");
                              setEditPubIdx(i);
                              const vid = videoIdOf(v.url);
                              const h = vid ? history.find((x) => x.bvid === vid) : null;
                              setEditOrig(h?.title || v.title || "");
                              setEditText(v.title || "");
                            }}
                          >
                            编辑
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                </table>
              </div>
              <div className="hint" style={{ margin: "14px 0 6px" }}>
                JSON 原始数据（点「发布」整份覆盖为选中内容；手动添加 / 移除会同步更新这里）：
              </div>
              <pre className="logs" style={{ maxHeight: 320 }}>
                {JSON.stringify(published, null, 2)}
              </pre>
            </>
          )}
        </div>
      )}

      {tab === "logs" && (
        <div className="card">
          <div className="row" style={{ marginBottom: 12 }}>
            <span className="muted">最近运行日志（最多 300 条）</span>
            <div className="spacer" />
            <button className="btn ghost" onClick={clearLogs}>清空</button>
          </div>
          {logs.length === 0 ? (
            <div className="empty">暂无日志。</div>
          ) : (
            <pre className="logs">
              {logs.map((l, i) => (
                <div key={i} className={`l-${l.level}`}>
                  {`${l.ts}  [${l.level}] ${l.text}`}
                </div>
              ))}
            </pre>
          )}
        </div>
      )}

      {tab === "settings" && (
        <div className="card">
          <h2>监控设置</h2>

          {warnings.length > 0 && (
            <div
              style={{
                border: "1px solid rgba(247,201,72,0.45)",
                borderRadius: 10,
                padding: "10px 12px",
                marginBottom: 14,
                background: "rgba(247,201,72,0.06)",
              }}
            >
              <b style={{ color: "var(--warn)" }}>
                ⚠ 有 {warnings.length} 行没识别出来，已跳过：
              </b>
              <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
                {warnings.map((w, i) => (
                  <li key={i} className="muted" style={{ fontSize: 12.5 }}>
                    {w}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="field">
            <div className="row" style={{ marginBottom: 4 }}>
              <label className="f" style={{ marginBottom: 0 }}>
                UP 主列表
              </label>
              <div className="spacer" />
              <span className="muted" style={{ fontSize: 12 }}>
                共 {upEntries.length} 个
                {upSel.size ? ` · 已选 ${upSel.size} 个` : ""}
              </span>
              <button
                className="btn ghost"
                style={{ color: "var(--err)", padding: "2px 8px" }}
                disabled={!upSel.size}
                onClick={deleteSelectedUps}
              >
                删除选中
              </button>
            </div>
            <div className="up-list" ref={upListRef}>
              {upEntries.length === 0 ? (
                <div className="empty" style={{ padding: 18 }}>
                  还没有监控对象，在下方粘贴链接添加。
                </div>
              ) : (
                upEntries.map((u) => (
                  <div
                    key={u.raw}
                    className={`up-row${upSel.has(u.raw) ? " on" : ""}`}
                    onClick={() => toggleUpSel(u.raw)}
                    title={u.raw}
                  >
                    <span className="n">{u.name}</span>
                    <span className="l">{u.link}</span>
                    {addingLine === u.raw && (
                      <span style={{ color: "var(--accent)", fontSize: 12, flex: "0 0 auto" }}>
                        检查中…
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <input
                ref={upAddRef}
                className="f"
                style={{ flex: "1 1 auto", width: "auto" }}
                value={upInput}
                onChange={(e) => setUpInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addUp()}
                placeholder="粘贴链接后点「添加」，自动追加到上面列表末尾（回车也行）"
              />
              <button className="btn" onClick={addUp} disabled={!!addingLine}>
                {addingLine ? "检查中…" : "添加"}
              </button>
            </div>
            <div className="hint">
              B站支持网页版 / 移动版空间链接、纯数字 mid、<code className="k">mid=xxx</code>，
              以及 b23.tv 短链；也支持 YouTube 频道链接（<code className="k">youtube.com/@名字</code> 或 <code className="k">channel/UC...</code>，保存时自动解析成频道 ID）。
              每行一个，可加备注名。点列表里的行选中，可批量删除。
              添加后会立即保存，并把该频道当前的最新视频记入「更新记录」。
            </div>
          </div>

          <div className="field">
            <label className="f">推送通道（每行一个，类型自动识别）</label>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <textarea
                className="f"
                style={{ flex: "1 1 260px", width: "auto", minWidth: 0 }}
                value={chText}
                onChange={(e) => setChText(e.target.value)}
                placeholder={"https://api.day.app/你的Key\nSCT你的Server酱Key\nhttps://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx"}
              />
              {/* 测试推送：会先把当前编辑落库再发，避免测到上一次的通道配置 */}
              <button
                className="btn"
                style={{ flex: "0 0 auto" }}
                onClick={testPush}
                disabled={busy}
                title="用当前通道发一条测试消息（会先保存上面的编辑）"
              >
                测试推送
              </button>
            </div>
            <div className="hint">
              支持 Bark / Server酱 / 企业微信 / 钉钉 / 自定义 Webhook。
              自建 Bark 可用 <code className="k">bark https://你的域名/Key</code> 强制指定类型。
            </div>
          </div>

          <div className="field">
            <label className="f">Cookie（强烈建议填写，可大幅降低被风控的概率）</label>
            <input
              className="f secret"
              type={secretType}
              name="bm_cookie"
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              data-lpignore="true"
              data-form-type="other"
              value={cookieInput}
              onChange={(e) => setCookieInput(e.target.value)}
              placeholder={settings?.cookie_set ? "已配置，留空则不修改" : "尚未配置"}
            />
            <div className="hint">
              {settings?.cookie_set ? (
                <>当前：<code className="k">{settings.cookie_masked}</code>　</>
              ) : null}
              <button className="btn ghost" style={{ padding: "2px 8px" }} onClick={startQr}>
                扫码登录 B站
              </button>
              {settings?.cookie_set && (
                <button className="btn ghost" style={{ padding: "2px 8px", marginLeft: 6 }} onClick={clearCookie}>
                  清除
                </button>
              )}
            </div>
          </div>

          <div className="field">
            <label className="f">AI Key（用于「编辑标题」里的 AI标题 功能，留空则不启用）</label>
            <input
              className="f secret"
              type={secretType}
              name="bm_ai_key"
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              data-lpignore="true"
              data-form-type="other"
              value={aiKeyInput}
              onChange={(e) => setAiKeyInput(e.target.value)}
              placeholder={settings?.ai_key_set ? "已配置，留空则不修改" : "尚未配置，形如 wk-xxxxxxxx"}
            />
            <div className="hint">
              {settings?.ai_key_set ? (
                <>当前：<code className="k">{settings.ai_key_masked}</code>　</>
              ) : null}
              Agnes AI（OpenAI 兼容接口，模型 <code className="k">agnes-3.0-flash</code>）。
              配置后「编辑标题」窗口里会多出一个「AI标题」按钮，一次给 5 条候选标题。
              {settings?.ai_key_set && (
                <button className="btn ghost" style={{ padding: "2px 8px", marginLeft: 6 }} onClick={clearAiKey}>
                  清除
                </button>
              )}
            </div>
          </div>

          <div className="row">
            <div className="field" style={{ flex: "0 0 160px" }}>
              <label className="f">检查周期（小时）</label>
              <input
                className="f"
                type="number"
                min={1}
                value={intervalH}
                onChange={(e) => setIntervalH(Number(e.target.value))}
              />
            </div>
            <div className="field" style={{ flex: "1 1 200px" }}>
              <label className="f">连续失败告警</label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 6 }}>
                <input
                  type="checkbox"
                  checked={failAlert}
                  onChange={(e) => setFailAlert(e.target.checked)}
                />
                <span className="muted">连续 5 轮全部失败时推一条告警</span>
              </label>
            </div>
          </div>

          <div className="hint" style={{ marginBottom: 14 }}>
            设置改动会在停手约 1 秒后自动保存（页面右上角显示保存状态），
            也可点右上角「保存设置」立即保存。
            注意：检查周期只是记录用途，真正的触发时间由 Vercel Cron 或外部定时器决定，
            需与 <code className="k">vercel.json</code> 里的 cron 表达式保持一致。
          </div>
        </div>
      )}

      {needAuth && (
        <div className="modal-mask">
          <div className="modal">
            <h2 style={{ marginBottom: 10 }}>需要访问口令</h2>
            <p className="hint" style={{ marginBottom: 12 }}>
              请输入部署时设置的环境变量 <code className="k">DASHBOARD_TOKEN</code>。
            </p>
            <input
              className="f secret"
              type={secretType}
              name="bm_dashboard_token"
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              data-lpignore="true"
              data-form-type="other"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && saveToken()}
              placeholder="DASHBOARD_TOKEN"
            />
            <div className="row" style={{ marginTop: 14, justifyContent: "center" }}>
              <button className="btn primary" onClick={saveToken}>确定</button>
            </div>
          </div>
        </div>
      )}

      {(editItem || editPubIdx !== null) && (
        <div className="modal-mask">
          <div
            className="modal"
            style={{ width: 560, maxWidth: "calc(100vw - 32px)", textAlign: "left" }}
          >
            <h2 style={{ marginBottom: 10 }}>编辑标题</h2>
            {/* 当前内容和原标题不一致时才提示，正好也是「恢复标题」有意义的时机 */}
            {editOriginalTitle && editText.trim() !== editOriginalTitle.trim() ? (
              <p className="hint" style={{ marginBottom: 8 }}>
                原标题：{editOriginalTitle}
              </p>
            ) : null}
            <textarea
              className="f"
              rows={3}
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              placeholder="输入发布时要使用的标题"
              autoFocus
            />
            <div className="hint" style={{ marginTop: 4, textAlign: "right" }}>
              字数：{[...editText].length}
            </div>

            {/* AI 生成的候选标题：点一条就替换到上面的输入框 */}
            {(aiBusy || aiErr || aiTitles.length > 0) && (
              <div className="ai-titles">
                <div className="ai-hint">
                  {aiBusy ? "AI 正在生成…" : aiErr ? aiErr : "点一条替换到上面的输入框："}
                </div>
                {aiTitles.map((t, i) => (
                  <button
                    key={`${i}-${t}`}
                    type="button"
                    className="ai-item"
                    onClick={() => setEditText(t)}
                    title="点击替换到输入框"
                  >
                    <span className="ai-idx">{i + 1}</span>
                    <span className="ai-text">{t}</span>
                    <span className="ai-len">{[...t].length}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="row" style={{ marginTop: 14, justifyContent: "center" }}>
              <button
                className="btn"
                onClick={aiTitle}
                disabled={aiBusy || busy}
                title="让 AI 按指定风格改写，一次给 5 条候选标题"
              >
                {aiBusy ? "生成中…" : "AI标题"}
              </button>
              {/* 只有「没有原始标题」时才禁用；当前已是原标题时保持可点，点了给一句提示
                  —— 否则按钮一直是灰的，看起来像这个功能不存在 */}
              <button
                className="btn"
                onClick={restoreTitle}
                disabled={busy || !editOrig.trim()}
                title="把标题还原成来自 B站/YouTube 的原始标题（仍需点「保存」生效）"
              >
                恢复标题
              </button>
              <button className="btn primary" onClick={saveEditTitle} disabled={busy}>
                保存
              </button>
              <button className="btn" onClick={closeEdit}>
                取消
              </button>
            </div>
            <p className="hint" style={{ marginTop: 10 }}>
              {editPubIdx !== null
                ? "保存后「发布数据」里这条的标题会更新；若该视频也在「更新记录」里，两处会一并同步。"
                : "保存后发布时将使用新标题；若该视频已在发布数据里，发布数据会同步更新。点「恢复标题」可一键还原为原始标题（也可清空输入框保存来还原）。"}
            </p>
          </div>
        </div>
      )}

      {qr && (
        <div className="modal-mask" onClick={closeQr}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginBottom: 10 }}>扫码登录 B站</h2>
            <div dangerouslySetInnerHTML={{ __html: qr.svg }} />
            <p className="hint" style={{ marginTop: 10 }}>{qrMsg}</p>
            <button className="btn" onClick={closeQr}>关闭</button>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
