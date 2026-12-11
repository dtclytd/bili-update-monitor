// 推送通道自测：起一个本地 HTTP 服务，检查各通道实际发出的请求
// 跑法：npm run test:push
import http from "http";
import { sendPush, pushAll } from "../src/lib/push";
import type { Channel } from "../src/lib/types";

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

interface Hit {
  url: string;
  method: string;
  contentType: string;
  body: string;
}

async function main() {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({
        url: req.url || "",
        method: req.method || "",
        contentType: String(req.headers["content-type"] || ""),
        body,
      });
      res.setHeader("Content-Type", "application/json");
      // 同时满足 bark(code=200)、wecom/dingtalk(errcode=0)
      res.end(JSON.stringify({ code: 200, message: "ok", errcode: 0, errmsg: "ok" }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  console.log("【1】Bark（GET，标题/正文进路径）");
  hits.length = 0;
  await sendPush({ type: "bark", target: `${base}/bark/MYKEY` }, "标题A", "正文B");
  ok("Bark 用的是 GET", hits[0]?.method === "GET", hits[0]?.method);
  ok("Bark URL 含 Key", hits[0]?.url.includes("MYKEY"), hits[0]?.url);
  ok("Bark URL 含标题（百分号编码）", decodeURIComponent(hits[0]?.url || "").includes("标题A"));
  ok("Bark URL 含正文（百分号编码）", decodeURIComponent(hits[0]?.url || "").includes("正文B"));
  ok("Bark URL 带 group 参数", hits[0]?.url.includes("group="));

  console.log("【2】企业微信（POST JSON，msgtype=text）");
  hits.length = 0;
  await sendPush({ type: "wecom", target: `${base}/wecom?key=x` }, "T", "B");
  const wb = JSON.parse(hits[0]?.body || "{}");
  ok("wecom POST", hits[0]?.method === "POST");
  ok("wecom msgtype=text", wb.msgtype === "text", JSON.stringify(wb));
  ok("wecom 正文含标题+内容", (wb.text?.content || "").includes("T") && wb.text.content.includes("B"));

  console.log("【3】钉钉（POST JSON，msgtype=markdown）");
  hits.length = 0;
  await sendPush({ type: "dingtalk", target: `${base}/ding?access_token=x` }, "T", "B");
  const db = JSON.parse(hits[0]?.body || "{}");
  ok("dingtalk msgtype=markdown", db.msgtype === "markdown", JSON.stringify(db));
  ok("dingtalk markdown 含标题", (db.markdown?.text || "").includes("T"));

  console.log("【4】自定义 Webhook（POST JSON，带 app/title/body/url）");
  hits.length = 0;
  await sendPush({ type: "webhook", target: `${base}/hook` }, "T", "B", "https://x/v/1");
  const hb = JSON.parse(hits[0]?.body || "{}");
  ok("webhook 带 app", !!hb.app, JSON.stringify(hb));
  ok("webhook 带 title/body/url", hb.title === "T" && hb.body === "B" && hb.url === "https://x/v/1");

  console.log("【5】空地址 / 无通道");
  hits.length = 0;
  let threw = false;
  try {
    await sendPush({ type: "bark", target: "" }, "T", "B");
  } catch {
    threw = true;
  }
  ok("空地址会报错", threw);
  const r = await pushAll([], "T", "B");
  ok("无通道时 ok=0", r.ok === 0);

  console.log("【6】一个通道坏、一个通道好 → 不影响");
  hits.length = 0;
  const r2 = await pushAll(
    [
      { type: "wecom", target: `${base}/ok` } as Channel,
      { type: "webhook", target: "http://127.0.0.1:1/dead" } as Channel,
    ],
    "T",
    "B"
  );
  ok("成功 1 个", r2.ok === 1, JSON.stringify(r2));
  ok("失败 1 个且有说明", r2.errs.length === 1);

  await new Promise<void>((r) => server.close(() => r()));
  console.log();
  console.log(`结果：${pass}/${pass + fail} 通过`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
