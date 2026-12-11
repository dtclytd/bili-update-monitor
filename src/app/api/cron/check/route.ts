// 定时检查入口（Vercel Cron 或外部定时器都打这个地址）
// 鉴权：Authorization: Bearer $CRON_SECRET，或带 DASHBOARD_TOKEN
//
// 关键修复：早期实现 `await performCheck(...)` 同步跑完整轮（逐 UP 间隔 4~6.5s +
// 风控降温，整轮常常 1~3 分钟），而外部定时器（如 cron-job.org）默认 30s 就断开报
// 「超时失败」。其实 Vercel 函数（maxDuration=300）还在后台跑，锁没释放 → 下一轮被
// 并发锁挡成 busy。
//
// 现在改成「快速应答」模式：立即回 200 + {started:true}，真正的一轮检查用 waitUntil
// 丢到后台跑（Vercel 保证 waitUntil 的任务会跑到完成）。外部定时器再也不会超时。
// 手动想看完整结果时可加 ?sync=1（同步跑完再返回）。

import { authorize, unauthorized } from "@/lib/auth";
import { performCheck } from "@/lib/flow";

// 兼容层：Vercel 用 waitUntil 保证后台任务跑完；非 Vercel（帽子云等 Node 运行时）
// 直接让 Promise 在后台继续即可 —— 常驻进程不会因响应返回而终止任务。
function deferBackground(p: Promise<unknown>): void {
  if (process.env.VERCEL) {
    // 动态引入，避免非 Vercel 环境打包/运行时报错
    import("@vercel/functions").then(({ waitUntil }) => waitUntil(p)).catch(() => { void p; });
  } else {
    void p;
  }
}

export const dynamic = "force-dynamic";
export const maxDuration = 300; // Hobby 上限 300s；Pro 可调到 800

function runAndLog() {
  const started = Date.now();
  return performCheck("cron")
    .then((s) => {
      const sec = ((Date.now() - started) / 1000).toFixed(1);
      console.log(
        `[cron] 检查完成：耗时 ${sec}s，新增 ${s.newVideos}，成功 ${s.succeeded}/失败 ${s.failed}` +
          (s.busy ? "（本轮被跳过：上轮仍在进行）" : "")
      );
    })
    .catch((e) => {
      console.error("[cron] 检查异常：", e);
    });
}

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  const url = new URL(req.url);
  const sync = url.searchParams.get("sync") === "1";

  if (sync) {
    // 手动调试用：同步跑完整轮并返回摘要（不含快照，避免体积过大）
    try {
      const summary = await performCheck("cron");
      const { snapshot, ...rest } = summary;
      return Response.json({ ...rest, mode: "sync" });
    } catch (e) {
      return Response.json(
        { ok: false, error: String((e as Error)?.message || e) },
        { status: 500 }
      );
    }
  }

  // 默认：快速应答 + 后台跑。立即回 200，避免外部定时器超时。
  deferBackground(runAndLog());
  return Response.json({
    ok: true,
    started: true,
    mode: "async",
    note: "检查已在后台启动，稍后到面板/日志查看结果；加 ?sync=1 可同步等待完整结果",
  });
}

export async function POST(req: Request) {
  return GET(req);
}
