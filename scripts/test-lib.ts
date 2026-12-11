// 核心逻辑自测（不联网）：解析函数 + 状态机 + 推送地址拼装
// 跑法：npm test
import {
  buildBarkUrl,
  cookieTicketExpiry,
  mergeCookies,
  parseChannels,
  parseUpLines,
  unparsedUrlLines,
  normalizeSettings,
} from "../src/lib/config";
import http from "http";
import { cookieExpiryHint, runCheck } from "../src/lib/monitor";
import { BiliClient, expandShortLinks, pickLatestArchive, resolveShortLink } from "../src/lib/bili";
import { latestYouTubeVideo, parseYouTubeFeed, resolveYouTubeHandle } from "../src/lib/youtube";
import {
  getPublishResult,
  parsePublishResult,
  savePublishResult,
} from "../src/lib/publish-result";
import {
  buildTitlePrompt,
  parseTitles,
  pickLongest,
  TITLE_MAX_CHARS,
  TITLE_MIN_CHARS,
} from "../src/lib/ai-title";
import type { Settings, UpStates, VideoInfo } from "../src/lib/types";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}  ${extra}`);
  }
}

function mockClient(map: Record<string, VideoInfo | Error>): BiliClient {
  return {
    latestVideo: async (mid: string) => {
      const v = map[mid];
      if (v instanceof Error) throw v;
      if (!v) throw new Error("没有 mock 数据");
      return v;
    },
    fetchName: async () => "MockName",
  } as unknown as BiliClient;
}

const S = (up_text: string): Settings => ({
  up_text,
  channels: [],
  cookie: "",
  fail_alert: true,
  interval_hours: 5,
  notify_enabled: true,
  ai_key: "",
});

async function main() {
  console.log("【1】UP 主链接解析");
  for (const [name, line, want] of [
    ["网页版投稿页", "https://space.bilibili.com/482019617/upload/video", "482019617"],
    ["移动版空间", "https://m.bilibili.com/space/482019617", "482019617"],
    ["无协议头", "space.bilibili.com/482019617", "482019617"],
    ["纯数字 mid", "482019617", "482019617"],
    ["带一堆参数", "https://space.bilibili.com/482019617/video?tid=0&pn=1", "482019617"],
    ["备注名在前", "影视飓风 https://space.bilibili.com/946974", "946974"],
    ["mid= 写法", "mid=123456", "123456"],
  ] as [string, string, string][]) {
    const got = parseUpLines(line);
    ok(name, got.length === 1 && got[0].mid === want, JSON.stringify(got));
  }
  ok(
    "视频链接应忽略",
    parseUpLines("https://www.bilibili.com/video/BV1MQhf6hEeE").length === 0
  );
  ok(
    "未解析的链接会被提示（不静默丢弃）",
    unparsedUrlLines("https://b23.tv/INVALIDLINK\n影视飓风").length === 1
  );
  ok(
    "备注名解析正确",
    parseUpLines("影视飓风 https://space.bilibili.com/946974")[0]?.alias === "影视飓风"
  );
  ok("重复 mid 去重", parseUpLines("111\nhttps://space.bilibili.com/111/x").length === 1);

  console.log("【2】推送通道识别");
  for (const [name, line, want] of [
    ["Bark", "https://api.day.app/abc123", "bark"],
    ["Server酱裸 key", "SCTabcdef", "serverchan"],
    ["Server酱完整 URL", "https://sctapi.ftqq.com/SCTabc.send", "serverchan"],
    ["企业微信", "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x", "wecom"],
    ["钉钉", "https://oapi.dingtalk.com/robot/send?access_token=x", "dingtalk"],
    ["自定义 webhook", "https://my.example.com/hook", "webhook"],
  ] as [string, string, string][]) {
    const got = parseChannels(line);
    ok(name, got.length === 1 && got[0].type === want, JSON.stringify(got));
  }
  ok(
    "显式前缀强制类型（自建 Bark）",
    parseChannels("bark https://my.example.com/key")[0]?.type === "bark"
  );
  ok("注释行被忽略", parseChannels("# 这是注释\nhttps://api.day.app/k").length === 1);

  console.log("【3】Bark 地址拼装");
  ok(
    "正常地址可拼出",
    !!buildBarkUrl("https://api.day.app/KEY", "标题", "正文")
  );
  ok("只填域名视为无效", buildBarkUrl("https://api.day.app/", "t", "b") === null);
  ok("裸 Key 自动补全域名", (buildBarkUrl("KEY123", "t", "b") || "").startsWith("https://api.day.app/KEY123/"));
  ok(
    "自建服务器带路径可用",
    (buildBarkUrl("https://x.com/bark/KEY", "t", "b") || "").includes("bark/KEY")
  );
  ok(
    "特殊字符被编码",
    (buildBarkUrl("https://api.day.app/K", "a/b", "c#d") || "").includes("a%2Fb")
  );

  console.log("【4】状态机（首次监控记更新 → 新视频 → 删稿静默 → 空 bvid → 失败）");
  let st: UpStates = {};
  let r = await runCheck(
    S("111111"),
    st,
    mockClient({ "111111": { bvid: "BV1", title: "A", pub_ts: 1, name: "", src: "投稿列表" } })
  );
  // 需求：新添加频道的最新视频要出现在「更新记录」里（不再只静默建基线）
  ok("首次监控把最新视频记为一次更新", r.result.history.length === 1, JSON.stringify(r.result.history));
  ok("首次记录的标题正确", r.result.history[0]?.title === "A", JSON.stringify(r.result.history[0]));
  ok("状态写入 bvid", r.state["111111"]?.bvid === "BV1");
  ok("记住来源接口（接口记忆）", r.state["111111"]?.src === "投稿列表");
  ok("首次记录后快照状态为 new", r.result.snapshot[0]?.state === "new");

  st = r.state;
  r = await runCheck(
    S("111111"),
    st,
    mockClient({ "111111": { bvid: "BV1", title: "A", pub_ts: 1, name: "", src: "投稿列表" } })
  );
  ok("同一视频不重复通知", r.result.history.length === 0);

  st = r.state;
  r = await runCheck(
    S("111111"),
    st,
    mockClient({ "111111": { bvid: "BV2", title: "B", pub_ts: 2, name: "", src: "空间动态" } })
  );
  ok(
    "新视频会通知",
    r.result.history.length === 1 && r.result.history[0].bvid === "BV2",
    JSON.stringify(r.result.history)
  );
  ok("新视频快照状态为 new", r.result.snapshot[0]?.state === "new");
  ok("来源更新为空间动态", r.state["111111"]?.src === "空间动态");
  ok("history 带 mid", r.result.history[0].mid === "111111");

  st = r.state;
  r = await runCheck(
    S("111111"),
    st,
    mockClient({ "111111": { bvid: "BV1", title: "A", pub_ts: 1, name: "", src: "投稿列表" } })
  );
  ok("回到已知视频 → 静默不通知", r.result.history.length === 0);
  ok("seen 里保留 BV2", (r.state["111111"]?.seen || []).includes("BV2"));

  st = r.state;
  r = await runCheck(
    S("111111"),
    st,
    mockClient({ "111111": { bvid: "", title: "x", pub_ts: 0, name: "", src: "投稿列表" } })
  );
  ok("空 bvid 不发废通知", r.result.history.length === 0);
  ok("空 bvid 快照记为失败", r.result.snapshot[0]?.state === "err");

  const st2: UpStates = {
    "111111": { bvid: "BV9", title: "旧标题", pub_ts: 1, name: "老王", seen: [], src: "投稿列表" },
  };
  r = await runCheck(S("111111"), st2, mockClient({ "111111": new Error("投稿列表：HTTP 412 风控拦截") }), { retryWaitMs: 20 });
  ok("失败时保留上次标题", r.result.snapshot[0]?.title === "旧标题");
  ok("失败时保留上次 UP 名", r.result.snapshot[0]?.name === "老王");
  ok("失败快照状态为 err", r.result.snapshot[0]?.state === "err");
  ok("整轮全失败被标记", r.result.allFailed === true);
  ok("失败时有 err 日志", r.result.logs.some((l) => l.level === "err"));

  console.log("【5】seen 上限 20");
  let st3: UpStates = {
    "111111": { bvid: "BV0", title: "t", pub_ts: 1, name: "n", seen: ["BV0"], src: "投稿列表" },
  };
  for (let i = 1; i <= 30; i++) {
    const rr = await runCheck(
      S("111111"),
      st3,
      mockClient({
        "111111": { bvid: `BV${i}`, title: `t${i}`, pub_ts: i, name: "", src: "投稿列表" },
      })
    );
    st3 = rr.state;
  }
  ok("seen 截断到 20", (st3["111111"]?.seen || []).length === 20, String(st3["111111"]?.seen.length));

  console.log("【6】设置补全");
  ok("空设置补默认值", normalizeSettings(null).interval_hours === 5);
  ok("非法周期被纠正", normalizeSettings({ interval_hours: 0 }).interval_hours === 5);
  ok(
    "空通道补一个占位（不误判为已配置）",
    normalizeSettings({ channels: [] }).channels.length === 1
  );

  console.log("【7】b23.tv 短链展开");
  ok(
    "无短链时原样返回",
    (await expandShortLinks("https://space.bilibili.com/123456")) ===
      "https://space.bilibili.com/123456"
  );
  ok("空文本安全", (await expandShortLinks("")) === "");

  // 用本地服务模拟「302 跳转 → 落地页含 space 链接」，
  // 验证 resolveShortLink 的跟随重定向 + 响应体兜底这条链（不依赖外网）
  const srv = http.createServer((req, res) => {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/to-space") {
      res.statusCode = 302;
      res.setHeader("Location", "/body");
      res.end();
    } else if (req.url === "/body") {
      res.end('<html><body><a href="https://space.bilibili.com/946974">x</a></body></html>');
    } else {
      // 落地页里没有任何 space 链接
      res.end("<html><body>nothing here</body></html>");
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as any).port;

  const resolved = await resolveShortLink(`http://127.0.0.1:${port}/to-space`);
  ok("跟随 302 + 响应体兜底能拿到 space 地址", resolved.includes("space.bilibili.com/946974"), resolved);

  const dead = await resolveShortLink(`http://127.0.0.1:${port}/nothing-here`, 3000);
  ok("落地页没有 space 链接时返回空串", dead === "", dead);

  const bogus = "https://b23.tv/ZZZZZZZZ";
  ok("展开失败时原样保留（不丢行）", (await expandShortLinks(bogus)) === bogus);

  const mixed = "影视飓风 https://b23.tv/ZZZZZZZZ\nhttps://space.bilibili.com/123456";
  ok("混合文本不破坏其它行", (await expandShortLinks(mixed)).includes("space.bilibili.com/123456"));

  await new Promise<void>((r) => srv.close(() => r()));

  console.log("【8】新视频必须真正推送（回归：曾漏掉推送这一步）");
  const pushHits: { url: string; body: string }[] = [];
  const pushSrv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      pushHits.push({ url: req.url || "", body });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ code: 200, errcode: 0 }));
    });
  });
  await new Promise<void>((r) => pushSrv.listen(0, "127.0.0.1", () => r()));
  const pport = (pushSrv.address() as any).port;

  const pst: UpStates = {
    "222222": {
      bvid: "BVold",
      title: "旧视频",
      pub_ts: 1,
      name: "小张",
      seen: ["BVold"],
      src: "投稿列表",
    },
  };
  const rPush = await runCheck(
    {
      up_text: "222222",
      channels: [{ type: "webhook", target: `http://127.0.0.1:${pport}/hook` }],
      cookie: "",
      fail_alert: true,
      interval_hours: 5,
      notify_enabled: true,
      ai_key: "",
    },
    pst,
    mockClient({
      "222222": { bvid: "BVnew", title: "新视频标题", pub_ts: 2, name: "小张", src: "投稿列表" },
    })
  );
  ok("检测到新视频时发出了推送", pushHits.length === 1, JSON.stringify(pushHits));
  ok("推送标题为「UP名 更新了」", (pushHits[0]?.body || "").includes("小张 更新了"));
  ok("推送正文含视频标题", (pushHits[0]?.body || "").includes("新视频标题"));
  ok(
    "推送正文含视频链接",
    (pushHits[0]?.body || "").includes("https://www.bilibili.com/video/BVnew")
  );
  ok("推送结果写进日志", rPush.result.logs.some((l) => l.text.includes("推送成功")));
  ok(
    "没有配置通道时有提示",
    (
      await runCheck(
        S("222222"),
        pst,
        mockClient({
          "222222": { bvid: "BVnew2", title: "t", pub_ts: 3, name: "小张", src: "投稿列表" },
        })
      )
    ).result.logs.some((l) => l.text.includes("没有配置推送通道"))
  );

  // 「消息通知」总开关关闭：有更新也不推送，但更新记录仍要保留
  pushHits.length = 0;
  const rMute = await runCheck(
    {
      up_text: "222222",
      channels: [{ type: "webhook", target: `http://127.0.0.1:${pport}/hook` }],
      cookie: "",
      fail_alert: true,
      interval_hours: 5,
      notify_enabled: false,
      ai_key: "",
    },
    pst,
    mockClient({
      "222222": { bvid: "BVmute", title: "静音视频", pub_ts: 4, name: "小张", src: "投稿列表" },
    })
  );
  ok("关闭消息通知时不推送", pushHits.length === 0, JSON.stringify(pushHits));
  ok("关闭消息通知时仍记录更新历史", rMute.result.history.length === 1);
  ok(
    "关闭消息通知时日志给出说明",
    rMute.result.logs.some((l) => l.text.includes("消息通知已关闭"))
  );

  await new Promise<void>((r) => pushSrv.close(() => r()));

  console.log("【9】YouTube 频道链接解析");
  const yt = parseUpLines("https://www.youtube.com/@Fatcat996/videos");
  ok("YouTube @handle 链接", yt.length === 1 && yt[0].platform === "youtube" && yt[0].mid === "@Fatcat996", JSON.stringify(yt));
  const ytc = parseUpLines("https://www.youtube.com/channel/UC1234567890abcdefghijkl");
  ok("YouTube channel/UC 链接", ytc.length === 1 && ytc[0].mid === "UC1234567890abcdefghijkl", JSON.stringify(ytc));
  const ytn = parseUpLines("youtube.com/@Fatcat996");
  ok("YouTube 无协议头", ytn.length === 1 && ytn[0].mid === "@Fatcat996", JSON.stringify(ytn));
  const ytp = parseUpLines("UC1234567890abcdefghijkl");
  ok("YouTube 纯频道 ID", ytp.length === 1 && ytp[0].mid === "UC1234567890abcdefghijkl", JSON.stringify(ytp));
  const yta = parseUpLines("胖猫 https://www.youtube.com/@Fatcat996/videos");
  ok("YouTube 备注名解析", yta.length === 1 && yta[0].alias === "胖猫" && yta[0].mid === "@Fatcat996", JSON.stringify(yta));
  ok(
    "YouTube 视频链接应忽略",
    parseUpLines("https://www.youtube.com/watch?v=dQw4w9WgXcQ").length === 0
  );
  const mixed2 = parseUpLines("https://space.bilibili.com/111\nhttps://www.youtube.com/@Fatcat996/videos");
  ok(
    "B站 + YouTube 混排各算一个",
    mixed2.length === 2 &&
      mixed2[0].platform === "bilibili" &&
      mixed2[1].platform === "youtube",
    JSON.stringify(mixed2)
  );

  console.log("【10】YouTube RSS 解析");
  const feed = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">',
    "<title>频道名</title>",
    "<author><name>频道名</name></author>",
    "<entry>",
    "<id>yt:video:AbCdEfGh123</id>",
    "<yt:videoId>AbCdEfGh123</yt:videoId>",
    "<title>新视频 &amp; 测试</title>",
    "<published>2026-09-26T12:00:00+00:00</published>",
    "<author><name>测试频道</name></author>",
    "</entry>",
    "<entry>",
    "<id>yt:video:OldVideo999</id>",
    "<yt:videoId>OldVideo999</yt:videoId>",
    "<title>旧视频</title>",
    "</entry>",
    "</feed>",
  ].join("\n");
  const fv = parseYouTubeFeed(feed);
  ok("RSS 取最新一条", !!fv && fv.bvid === "AbCdEfGh123", JSON.stringify(fv));
  ok("RSS 标题实体解码", !!fv && fv.title === "新视频 & 测试", JSON.stringify(fv?.title));
  ok(
    "RSS 发布时间转时间戳",
    !!fv && fv.pub_ts === Math.floor(Date.parse("2026-09-26T12:00:00+00:00") / 1000),
    String(fv?.pub_ts)
  );
  ok("RSS 链接为 watch?v=", !!fv && fv.url === "https://www.youtube.com/watch?v=AbCdEfGh123");
  ok("RSS 来源标记 YouTube", !!fv && fv.src === "YouTube");
  ok("空 feed 返回 null", parseYouTubeFeed("<feed></feed>") === null);

  console.log("【11】YouTube @handle 解析");
  ok(
    "channel/UC 链接直接返回（无需网络）",
    (await resolveYouTubeHandle("https://www.youtube.com/channel/UC1234567890abcdefghijkl")) ===
      "https://www.youtube.com/channel/UC1234567890abcdefghijkl"
  );
  const ytSrv = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/@somehandle") {
      res.end('<html><script>{"externalId":"UC1234567890abcdefghijkl"}</script></html>');
    } else {
      res.end("<html>no id here</html>");
    }
  });
  await new Promise<void>((r) => ytSrv.listen(0, "127.0.0.1", () => r()));
  const ytPort = (ytSrv.address() as any).port;
  const gotId = await resolveYouTubeHandle(`http://127.0.0.1:${ytPort}/@somehandle`);
  ok(
    "@handle 页面能解析出频道 ID",
    gotId === "https://www.youtube.com/channel/UC1234567890abcdefghijkl",
    gotId
  );
  const noId = await resolveYouTubeHandle(`http://127.0.0.1:${ytPort}/@noid`);
  ok("页面里没有 ID 时返回空串", noId === "", noId);
  await new Promise<void>((r) => ytSrv.close(() => r()));

  console.log("【12】失败自动重试（连续 5 次失败才判失败）");
  let flakyCalls = 0;
  const flaky = {
    latestVideo: async () => {
      flakyCalls++;
      if (flakyCalls < 3) throw new Error("投稿列表：HTTP 412 风控拦截");
      return { bvid: "BVr1", title: "重试后成功", pub_ts: 1, name: "", src: "投稿列表" };
    },
    fetchName: async () => "MockName",
  } as unknown as BiliClient;
  // 预置同一条 bvid 的状态，让这轮不是「首次监控」，专测重试路径
  const rr = await runCheck(
    S("333333"),
    { "333333": { bvid: "BVr1", title: "t", pub_ts: 0, name: "n", seen: ["BVr1"], src: "" } },
    flaky,
    { retryWaitMs: 20 }
  );
  ok("失败后重试成功计入正常", rr.result.ok === 1 && rr.result.err === 0, JSON.stringify(rr.result));
  ok("记录了重试日志", rr.result.logs.some((l) => l.text.includes("第 1/5 次失败")));
  ok("记录了重试成功日志", rr.result.logs.some((l) => l.text.includes("第 3 次尝试成功")));
  ok("重试成功后状态为 ok", rr.result.snapshot[0]?.state === "ok");

  let deadCalls = 0;
  const deadClient = {
    latestVideo: async () => {
      deadCalls++;
      throw new Error("投稿列表：HTTP 412 风控拦截");
    },
    fetchName: async () => "MockName",
  } as unknown as BiliClient;
  const rf = await runCheck(S("444444"), {}, deadClient, { retryWaitMs: 20 });
  ok("恰好尝试 5 次（1 次原始 + 4 次重试）", deadCalls === 5, String(deadCalls));
  ok("连续失败后才记为失败", rf.result.err === 1 && rf.result.ok === 0);
  ok("最终失败日志", rf.result.logs.some((l) => l.text.includes("连续 5 次尝试仍失败")));
  ok("失败快照状态 err", rf.result.snapshot[0]?.state === "err");
  ok("整轮全失败被标记", rf.result.allFailed === true);

  console.log("【13】Cookie 合并（扫码登录不覆盖手动粘贴的完整 Cookie）");
  const merged = mergeCookies("SESSDATA=old; buvid3=keepme; rpdid=xyz", "SESSDATA=new; bili_jct=abc");
  ok("新值覆盖同名键", merged.includes("SESSDATA=new"), merged);
  ok("旧键全部保留", merged.includes("buvid3=keepme") && merged.includes("rpdid=xyz"), merged);
  ok("新键追加", merged.includes("bili_jct=abc"), merged);
  ok("旧 Cookie 为空时整体采用新值", mergeCookies("", "a=1; b=2") === "a=1; b=2");
  ok("新 Cookie 为空时保留旧值", mergeCookies("a=1", "") === "a=1");

  console.log("【14】重试深度随剩余 UP 数自适应（预算紧张不再整体跳过尾部）");
  const callCnt: Record<string, number> = {};
  const perMidFail = {
    latestVideo: async (mid: string) => {
      callCnt[mid] = (callCnt[mid] || 0) + 1;
      throw new Error("HTTP 412 风控拦截");
    },
    fetchName: async () => "MockName",
  } as unknown as BiliClient;
  const rFair = await runCheck(
    S("7711\n7722"),
    {},
    perMidFail,
    {
      retryWaitMs: 20,
      timeBudgetMs: 600,
      attemptCostMs: 500,
      politeMs: 5,
      riskBackoffMs: 0, // 测试里不要真的等，只验证重试深度自适应
      riskBackoffBudgetMs: 0,
    }
  );
  ok(
    "预算紧张时每个 UP 仍至少被尝试一次",
    rFair.result.err === 2 && rFair.result.snapshot.every((s) => s.state === "err"),
    JSON.stringify(callCnt)
  );
  ok("排在前面、预算紧张的 UP 只尝试一次", callCnt["7711"] === 1, JSON.stringify(callCnt));
  ok(
    "排在最后、预算宽松的 UP 仍可重试到上限",
    (callCnt["7722"] || 0) > 1,
    JSON.stringify(callCnt)
  );
  ok("没有 UP 被整体跳过（无「已用完」日志）", !rFair.result.logs.some((l) => l.text.includes("已用完")));

  console.log("【15】空间动态挑最新视频（回归：置顶的旧视频不能顶掉最新）");
  // 真实数据取自 mid 349987977「船夫说历史」：置顶了一条 2022 年的老视频，
  // 早期实现取「第一条 AV」会永远返回这条置顶旧视频，导致再也发现不了新视频。
  const dyn = (over: any) => ({
    type: "DYNAMIC_TYPE_AV",
    modules: {
      module_author: { name: "船夫说历史", pub_ts: over.pub },
      module_dynamic: {
        major: {
          archive: { bvid: over.bvid, title: over.title, pubdate: over.pub, duration: over.dur },
        },
      },
      ...(over.pinned ? { module_tag: { text: "置顶" } } : {}),
    },
  });
  const dynItems = [
    dyn({ bvid: "BV1yG411F76u", title: "2022 置顶旧视频", pub: 1668346875, dur: 1247, pinned: true }),
    { type: "DYNAMIC_TYPE_FORWARD", modules: { module_author: { name: "船夫说历史", pub_ts: 1791365411 } } },
    {
      type: "DYNAMIC_TYPE_AV",
      modules: {
        module_author: { name: "船夫说历史", pub_ts: 1791347984 },
        module_dynamic: { major: { archive: { bvid: "BV14Hpu6bEFU", title: "最新视频", duration_text: "20:22" } } },
      },
    },
    dyn({ bvid: "BV171Hz6hELp", title: "次新视频", pub: 1791078762, dur: 900 }),
  ];
  const picked = pickLatestArchive(dynItems);
  ok("取真正最新的一条（不被置顶旧视频顶住）", picked?.bvid === "BV14Hpu6bEFU", JSON.stringify(picked));
  ok("置顶的旧视频不会成为结果", picked?.bvid !== "BV1yG411F76u");
  ok("duration_text（MM:SS）解析为秒", picked?.duration === 1222, String(picked?.duration));
  ok("作者名解析", picked?.name === "船夫说历史", String(picked?.name));
  ok(
    "动态流顺序异常（旧的排前面）也取最新",
    pickLatestArchive([dynItems[3], dynItems[2]])?.bvid === "BV14Hpu6bEFU"
  );
  const pinnedNewest = [
    dyn({ bvid: "BVnew", title: "置顶的最新视频", pub: 1791347984, dur: 600, pinned: true }),
    dyn({ bvid: "BVold", title: "更早的视频", pub: 1791078762, dur: 600 }),
  ];
  ok("置顶的若就是最新视频，要能正确选中（不能一律跳过置顶）", pickLatestArchive(pinnedNewest)?.bvid === "BVnew");
  ok(
    "没有视频投稿时返回 null",
    pickLatestArchive([{ type: "DYNAMIC_TYPE_FORWARD", modules: { module_author: { name: "X", pub_ts: 1 } } }]) === null
  );
  ok("空数组返回 null", pickLatestArchive([]) === null);

  console.log("【16】重建基线时 seen 去重（新增频道重置状态后）");
  const dupState: UpStates = {
    "555555": { bvid: "", title: "", pub_ts: 0, name: "n", seen: ["BV1", "BV2"], src: "" },
  };
  const rDup = await runCheck(
    S("555555"),
    dupState,
    mockClient({ "555555": { bvid: "BV1", title: "t", pub_ts: 1, name: "", src: "投稿列表" } })
  );
  const seenDup = rDup.state["555555"]?.seen || [];
  ok("重建基线后 seen 无重复", new Set(seenDup).size === seenDup.length, JSON.stringify(seenDup));
  ok("重建基线保留原有 seen", seenDup.includes("BV2"), JSON.stringify(seenDup));
  ok("重建基线（新增频道重置后）同样记为一次更新", rDup.result.history.length === 1);

  console.log("【17】风控降温（命中风控后减速，且有整轮预算上限）");
  const riskFail = {
    latestVideo: async () => {
      throw new Error("投稿列表：投稿接口风控(-352)");
    },
    fetchName: async () => "N",
  } as unknown as BiliClient;
  const tRisk = Date.now();
  const rRisk = await runCheck(S("8801\n8802\n8803"), {}, riskFail, {
    retryWaitMs: 0,
    timeBudgetMs: 60000,
    attemptCostMs: 1,
    politeMs: 0,
    riskBackoffMs: 1000,
    riskBackoffBudgetMs: 1500,
  });
  const cooled = rRisk.result.logs.filter((l) => l.text.includes("风控降温"));
  ok("命中风控会降温等待", cooled.length === 2, JSON.stringify(cooled.map((l) => l.text)));
  const elapsed = Date.now() - tRisk;
  ok("降温总时长受整轮预算约束（约 1.5 秒）", elapsed >= 1400 && elapsed < 4000, String(elapsed));
  ok("3 个 UP 仍然都被尝试（没有整体跳过）", rRisk.result.err === 3, String(rRisk.result.err));

  const plainFail = {
    latestVideo: async () => {
      throw new Error("网络超时");
    },
    fetchName: async () => "N",
  } as unknown as BiliClient;
  const rPlain = await runCheck(S("8804\n8805"), {}, plainFail, {
    retryWaitMs: 0,
    timeBudgetMs: 60000,
    attemptCostMs: 1,
    politeMs: 0,
    riskBackoffMs: 1000,
    riskBackoffBudgetMs: 1000,
  });
  ok(
    "非风控失败不触发风控降温",
    !rPlain.result.logs.some((l) => l.text.includes("风控降温"))
  );

  console.log("【18】bootstrap 不覆盖用户 Cookie 里的设备指纹");
  const origFetch = globalThis.fetch;
  const fakeResp = (setCookies: string[], json: any) =>
    ({
      headers: {
        getSetCookie: () => setCookies,
        get: (k: string) => (k.toLowerCase() === "set-cookie" ? setCookies[0] || null : null),
      },
      json: async () => json,
      text: async () => "",
      url: "",
    }) as any;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes("finger/spi")) return fakeResp([], { data: { b_3: "SPI_BUVUD3", b_4: "SPI_BUVUD4" } });
    return fakeResp(["rpdid=SETCOOKIE_RPDID; Path=/", "buvid3=SETCOOKIE_BUVUD3; Path=/"], {});
  }) as any;
  try {
    // 有 Cookie：用户自带的指纹一律不能被覆盖
    const c = new BiliClient(
      "SESSDATA=abc; buvid3=USER_BUVUD3; buvid4=USER_BUVUD4; _uuid=USER_UUID; b_lsid=USER_LSID; b_nut=111"
    ) as any;
    await c.bootstrap();
    ok("用户 buvid3 不被 SPI 覆盖", c.cookies.get("buvid3") === "USER_BUVUD3", c.cookies.get("buvid3"));
    ok("用户 buvid4 不被 SPI 覆盖", c.cookies.get("buvid4") === "USER_BUVUD4", c.cookies.get("buvid4"));
    ok("用户 _uuid 不被随机值覆盖", c.cookies.get("_uuid") === "USER_UUID", c.cookies.get("_uuid"));
    ok("用户 b_lsid 不被随机值覆盖", c.cookies.get("b_lsid") === "USER_LSID", c.cookies.get("b_lsid"));
    ok("用户 b_nut 不被覆盖", c.cookies.get("b_nut") === "111", c.cookies.get("b_nut"));
    ok("用户 buvid3 不被 set-cookie 覆盖", c.cookies.get("buvid3") !== "SETCOOKIE_BUVUD3");
    ok("非用户字段仍会吸收 set-cookie", c.cookies.get("rpdid") === "SETCOOKIE_RPDID");
    ok("缺失的 CURRENT_FNVAL 会被补齐", c.cookies.get("CURRENT_FNVAL") === "4048", c.cookies.get("CURRENT_FNVAL"));

    // 无 Cookie：buvid3 用服务端下发的（set-cookie 优先，其次 SPI），不能为空
    const anon = new BiliClient("") as any;
    await anon.bootstrap();
    const anonB3 = String(anon.cookies.get("buvid3") || "");
    ok(
      "匿名模式采用服务端下发的 buvid3",
      anonB3 === "SETCOOKIE_BUVUD3" || anonB3 === "SPI_BUVUD3",
      anonB3
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log("【19】Cookie 过期检测（bili_ticket_expires）");
  const nowSec = Math.floor(Date.now() / 1000);
  ok("读到过期时间", cookieTicketExpiry("a=1; bili_ticket_expires=1790517751; b=2") === 1790517751);
  ok("没有该字段返回 0", cookieTicketExpiry("a=1; b=2") === 0);
  ok("空 Cookie 返回 0", cookieTicketExpiry("") === 0);
  ok(
    "过期的 Cookie 会给出提示",
    cookieExpiryHint(`bili_ticket_expires=${nowSec - 86400}`).includes("过期")
  );
  ok(
    "未过期的 Cookie 不提示",
    cookieExpiryHint(`bili_ticket_expires=${nowSec + 86400}`) === ""
  );

  console.log("【20】YouTube 三级降级（官方 feed 抽风时不再直接判失败）");
  const origFetchYt = globalThis.fetch;
  const resp = (status: number, body: string) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      json: async () => JSON.parse(body),
      headers: { getSetCookie: () => [], get: () => null },
    }) as any;
  const feedXml = (vid: string, title: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">\n` +
    `<entry><yt:videoId>${vid}</yt:videoId><title>${title}</title>` +
    `<published>2026-10-12T00:00:00+00:00</published><author><name>测试频道</name></author></entry>\n</feed>`;
  const TEST_UC = "UC1234567890abcdefghijkl";

  // A. channel_id 形态 404 → 自动换 playlist_id 形态
  {
    const seen: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      seen.push(u);
      if (u.includes("channel_id=")) return resp(404, "not found");
      if (u.includes("playlist_id=UU")) return resp(200, feedXml("BBBBBBBBBBB", "播放列表通道"));
      return resp(404, "");
    }) as any;
    try {
      const v = await latestYouTubeVideo(TEST_UC);
      ok("channel_id 404 时换 playlist_id 通道", v.bvid === "BBBBBBBBBBB", JSON.stringify(v));
      ok(
        "确实依次试了两条 feed URL",
        seen.some((u) => u.includes("channel_id=")) && seen.some((u) => u.includes("playlist_id=UU")),
        JSON.stringify(seen)
      );
    } finally {
      globalThis.fetch = origFetchYt;
    }
  }

  // B. 两条 feed 全挂 → 频道页兜底（richGridRenderer 之后首个 videoId）+ oEmbed 取标题
  {
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes("feeds/videos.xml")) return resp(500, "boom");
      if (u.includes("/oembed")) return resp(200, JSON.stringify({ title: "页面兜底标题", author_name: "测试频道" }));
      if (u.includes("/videos"))
        return resp(
          200,
          `<html><head><meta property="og:title" content="测试频道"></head>` +
            `<body>页头无关 videoId "videoId":"ZZZZZZZZZZZ" 之后是网格 richGridRenderer ` +
            `"videoId":"CCCCCCCCCCC"</body></html>`
        );
      return resp(404, "");
    }) as any;
    try {
      const v = await latestYouTubeVideo(TEST_UC);
      ok("feed 全挂时用频道页兜底", v.bvid === "CCCCCCCCCCC", JSON.stringify(v));
      ok("只取视频网格里的第一个（忽略页头无关 videoId）", v.bvid !== "ZZZZZZZZZZZ", v.bvid);
      ok("兜底标题走 oEmbed", v.title === "页面兜底标题", v.title);
      ok("兜底来源标记为「YouTube 页面」", v.src === "YouTube 页面", v.src);
      ok("兜底频道名取自频道页", v.name === "测试频道", v.name);
    } finally {
      globalThis.fetch = origFetchYt;
    }
  }

  // C. 三条通道全失败 → 抛错，且错误信息里能看出试过哪些通道
  {
    globalThis.fetch = (async () => resp(404, "not found")) as any;
    try {
      let msg = "";
      try {
        await latestYouTubeVideo(TEST_UC);
      } catch (e) {
        msg = String((e as Error).message);
      }
      ok(
        "三条通道都失败时抛错并说明试过哪些",
        msg.includes("channel_id") && msg.includes("playlist_id") && msg.includes("频道页"),
        msg
      );
    } finally {
      globalThis.fetch = origFetchYt;
    }
  }

  console.log("【21】发布结果解析（面板顶部「最近发布」卡片）");
  const mkReq = (qs: string) => new Request("https://example.com/api/published/report" + qs);
  {
    const r1 = parsePublishResult(mkReq("?ok=3&fail=1&total=4"), null);
    ok("query 参数解析", !!r1 && r1.ok === 3 && r1.fail === 1 && r1.total === 4, JSON.stringify(r1));

    const r2 = parsePublishResult(mkReq(""), { ok: 2, fail: 0 });
    ok("JSON body 解析 + 缺 total 时按 ok+fail 推断", !!r2 && r2.total === 2, JSON.stringify(r2));

    const r3 = parsePublishResult(mkReq("?success=5&failed=2"), null);
    ok(
      "参数别名兼容（success / failed）",
      !!r3 && r3.ok === 5 && r3.fail === 2 && r3.total === 7,
      JSON.stringify(r3)
    );

    ok("只给 total、没有成败字段 → 视为没上报", parsePublishResult(mkReq("?total=9"), null) === null);
    ok("完全没有参数 → 视为没上报", parsePublishResult(mkReq(""), null) === null);

    const r4 = parsePublishResult(mkReq("?ok=1&note=%E6%B5%8B%E8%AF%95"), null);
    ok("note 解析（URL 解码）", !!r4 && r4.note === "测试", JSON.stringify(r4));

    const saved = await savePublishResult({ ok: 3, fail: 1, total: 4, source: "report" });
    const back = await getPublishResult();
    ok(
      "写入后可读回（只保留最新一条）",
      !!back && back.ok === 3 && back.fail === 1 && back.source === "report",
      JSON.stringify(back)
    );
    ok("自动补完成时间", saved.at > 0, String(saved.at));
  }

  console.log("【22】AI 标题（提示词组装 + 返回清洗）");
  {
    const p = buildTitlePrompt("停棺4年、30年争产恩怨，「味王」背后的豪门家族之争", 5);
    ok("提示词里带上原标题", p.user.includes("停棺4年、30年争产恩怨"));
    ok("提示词里带上风格样例", p.user.includes("三得利鸟井家族的财富密码"));
    ok("提示词里声明了字数上限", p.user.includes(String(TITLE_MAX_CHARS)));
    ok("提示词里声明了字数的下限（否则模型只写 20 出头）", p.user.includes(String(TITLE_MIN_CHARS)));
    const strict = buildTitlePrompt("测试标题", 8, true);
    ok("兜底档下限更宽松", strict.user.includes(String(TITLE_MAX_CHARS - 6)));
    ok("兜底档明确警告「超长会被丢弃」", strict.user.includes("被直接丢弃"));
    ok("提示词要求输出 5 行", p.user.includes("只输出 5 行标题"));
    ok("system 里禁止解释", p.system.includes("不解释"));

    // 模型返回：带序号 + 引号 + markdown 粗体 + 空行
    const raw1 = [
      "1. 味王停棺四年家族争产密码，从豪门恩怨到商业帝国裂痕",
      "",
      '2. "味王豪门30年争产真相，从停棺四载到品牌生死存亡线"',
      "3. **味王停棺四年豪门秘密，从传承断裂到财富分配暗战**",
      "4. 「味王家族停棺四年博弈局，从内部撕扯到品牌命运走向」",
      "- 味王停棺四年豪门秘闻，从三十年恩怨到商业版图重塑",
    ].join("\n");
    const t1 = parseTitles(raw1, 5);
    ok("去掉序号/引号/粗体后拿到 5 条", t1.length === 5, JSON.stringify(t1));
    ok("第一条不含序号", !/^\d/.test(t1[0]), t1[0]);
    ok("第二条不含引号", !t1[1].includes('"'), t1[1]);
    ok("第三条不含 markdown 粗体", !t1[2].includes("**"), t1[2]);
    ok("第四条不含书名号/引号", !/[「」]/.test(t1[3]), t1[3]);

    // 超长过滤 + 去重 + 截断到 count
    const long = "长".repeat(TITLE_MAX_CHARS + 1);
    const raw2 = [long, "标题甲", "标题甲", "标题乙", "标题丙", "标题丁"].join("\n");
    const t2 = parseTitles(raw2, 5);
    ok("超长标题被丢掉", !t2.includes(long), JSON.stringify(t2));
    ok("重复标题去重", t2.filter((x) => x === "标题甲").length === 1, JSON.stringify(t2));
    ok("最多只取 count 条", parseTitles(raw2, 2).length === 2, JSON.stringify(parseTitles(raw2, 2)));

    // 兜底：多条挤在一行用「1. 2. 3.」分隔
    const t3 = parseTitles("1. 标题一 2. 标题二 3. 标题三", 5);
    ok("单行多条能拆开", t3.length >= 2, JSON.stringify(t3));

    ok("空返回得到空数组", parseTitles("", 5).length === 0);
    ok("只有空白得到空数组", parseTitles("  \n\n ", 5).length === 0);

    // pickLongest：优先给长的（用户希望标题尽量写满 30 字），但保持模型给的先后顺序
    const pool = ["短的", "中等长度的标题啊", "这是最长的一条标题内容", "另一个中等长度标题"];
    const picked = pickLongest(pool, 2);
    ok("pickLongest 取到最长两条", picked.length === 2, JSON.stringify(picked));
    ok(
      "pickLongest 保留了最长的两条",
      picked.includes("这是最长的一条标题内容") && picked.includes("另一个中等长度标题"),
      JSON.stringify(picked)
    );
    ok(
      "pickLongest 保持原有先后顺序",
      picked[0] === "这是最长的一条标题内容",
      JSON.stringify(picked)
    );
    ok("候选不足 n 时原样返回", pickLongest(["甲", "乙"], 5).length === 2);
  }

  console.log();
  console.log(`结果：${pass}/${pass + fail} 通过`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
