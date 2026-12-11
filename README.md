# B站 UP主更新监控 · Vercel 版

把桌面版（PyQt5 常驻程序）的监控能力搬到 **Vercel Serverless** 上：
定时检查 UP 主更新 → 发现新视频 → 多通道推送，并提供一个网页面板查看状态、更新记录、日志和配置。

> **检查周期：每 5 小时一次**（可在设置里改，需与 cron 表达式一致）

---

## ⭐ 免费版（Hobby）能用吗？

**能用，功能一个不少。** 唯一要变的是「**谁来每 5 小时触发一次检查**」。

Vercel 免费版自带的 Cron 只能**一天跑一次**（写 `0 */5 * * *` 会让**部署直接失败**），
所以免费版必须用**外部定时器**去打 `/api/cron/check`。三种免费方案任选其一：

| 方案 | 要额外注册吗 | 时间可靠性 | 说明 |
|---|---|---|---|
| **GitHub Actions**（最省事，仓库里已带配置） | ❌ 不用 | 好（可能延迟几分钟） | 代码本来就在 GitHub 上，`.github/workflows/check.yml` 改一行域名即可 |
| **Upstash QStash** | ✅ 要（和配 Redis 是同一个账号） | 最好（按分钟准点） | 免费 500 条/天，我们只用约 5 条 |
| **cron-job.org** | ✅ 要 | 好 | 网页点几下就能建 |

免费版的其它限制对这个项目**基本没有影响**：

| 免费版限制 | 对本项目的影响 |
|---|---|
| 函数最长 300 秒 | 单次检查实测 **5~10 秒**，远低于上限（代码里还有 280s 时间预算兜底，重试深度随 UP 数自适应）|
| 每月 100 万次函数调用 | 每 5 小时一次 ≈ **每月 145 次** |
| Upstash Redis 免费层（1 万次命令/天）| 我们约 **100 次/天** |
| 无 Static IP / Secure Compute | 仅影响「固定出口 IP 抗风控」，非必需（填 Cookie 更有效）|

> ⚠️ 唯一要留意的坑：**GitHub Actions 的定时任务在仓库连续 60 天没有提交后会被自动暂停**
> （GitHub 会发邮件，点一下就能恢复）。想彻底省心就用 QStash。
>
> ⚠️ 另外，Vercel Hobby 套餐按条款仅限**非商业的个人使用**，个人监控工具没问题。

---

## 一、先说清楚：为什么不能"原样搬"

桌面版是「常驻进程 + 自己 sleep 轮询」，而 Vercel 是 **Serverless**：没有常驻进程、每次调用都是全新的无状态进程、函数有时长上限。
所以架构必须改成：

```
外部定时器 (每 5 小时)
      │  HTTP GET /api/cron/check
      ▼
Vercel Function ── 读配置/状态 ──► Upstash Redis（状态、历史、日志、锁）
      │
      ├─ 抓 B站接口（WBI 签名 + 三级降级 + 接口记忆）
      ├─ 状态机比对（首次监控记更新 / 新视频 / 删稿静默 / 失败保名）
      └─ 命中新视频 → 推送（Bark / Server酱 / 企业微信 / 钉钉 / Webhook）
```

### 功能对照

| 桌面版功能 | Vercel 版 | 说明 |
|---|---|---|
| 多 UP 主监控 | ✅ 完整保留 | 同一套链接解析规则 |
| 每 N 分钟/小时轮询 | ✅ 改为外部定时触发 | 见第四节「定时触发」 |
| WBI 签名 + 三级降级（投稿列表→空间动态→RSSHub） | ✅ 完整移植 | `src/lib/bili.ts` |
| 接口记忆（`prefer`，少打无效请求） | ✅ 完整移植 | 存在 Redis 里 |
| 状态机（首次监控记更新/新视频/删稿静默/空 bvid 跳过） | ✅ 完整移植 | `src/lib/monitor.ts`（首次监控到的频道，会把它的当前最新视频记为一次更新：写进更新记录并推送） |
| 5 种推送通道 | ✅ 完整移植 | `src/lib/push.ts` |
| 连续 5 轮失败告警 | ✅ 完整移植 | 跨调用累计在 Redis |
| 更新记录（200 条） | ✅ 完整移植 | 网页面板「更新记录」 |
| 扫码登录拿 Cookie | ✅ 改为接口实现 | 见第五节 |
| Cookie 抗风控 | ✅ 完整保留 | 面板「设置」里填 |
| 运行日志 | ✅ 完整保留 | 网页面板「运行日志」 |
| 毛玻璃 UI / 托盘 / 开机自启 / 窗口位置记忆 | ❌ 不适用 | 这些是桌面端专有，Vercel 上由**网页面板**替代 |

---

## 二、目录结构

```
视频更新监控vercel/            ← 本项目根目录（直接推到 GitHub 即可）
├── src/
│   ├── lib/
│   │   ├── bili.ts        B站客户端（WBI 签名 / 降级链 / 接口记忆 / 短链展开）
│   │   ├── monitor.ts     一轮检查 + 状态机 + 失败告警
│   │   ├── push.ts        5 种推送通道
│   │   ├── store.ts       Upstash Redis（无配置时退化为内存，仅供本地）
│   │   ├── flow.ts        编排：加锁 → 检查 → 落盘 → 告警
│   │   ├── config.ts      常量 / 解析函数 / 默认配置
│   │   ├── auth.ts        接口鉴权
│   │   └── types.ts
│   └── app/
│       ├── page.tsx       网页面板
│       └── api/           status / settings / check / cron / history / logs / test-push / login
├── scripts/
│   ├── test-lib.ts        核心逻辑自测（141 项，不联网）
│   ├── test-push.ts       推送通道自测（16 项，本地 mock）
│   └── make-icon.mjs      重新生成站点图标（改 LOGO 后跑一次：`node scripts/make-icon.mjs`）
├── public/
│   └── favicon.ico        站点图标（页头那个粉底渐变的「B」方块，含 16~256 六个尺寸）
├── .github/
│   └── workflows/
│       └── check.yml      ⭐ 免费版(Hobby)的定时器：GitHub Actions 每 5 小时打一次
├── vercel.json            部署配置（默认**不含** cron，任何套餐都能部署成功）
├── vercel.cron.json       Pro 用：含 `0 */5 * * *` 定时任务
└── .env.example           环境变量模板
```

---

## 三、环境变量

### 必填

| 变量 | 说明 |
|---|---|
| `UPSTASH_REDIS_REST_URL` | Upstash Redis 的 REST 地址。**不配的话状态/历史/日志每次调用都会丢** |
| `UPSTASH_REDIS_REST_TOKEN` | 同上，配套 Token |

> 若你用的是旧版 Vercel KV 集成，变量名是 `KV_REST_API_URL` / `KV_REST_API_TOKEN`，代码两者都认。

### 强烈建议

| 变量 | 说明 |
|---|---|
| `DASHBOARD_TOKEN` | 面板口令。**不设置则所有接口公开**，任何人都能看你的配置、触发检查。设置后打开面板输入一次即可（存 localStorage） |
| `CRON_SECRET` | Vercel Cron 触发时会自动带上 `Authorization: Bearer $CRON_SECRET`，用于校验请求来源 |

### 可选调优

| 变量 | 默认 | 说明 |
|---|---|---|
| `CHECK_TIME_BUDGET_MS` | `280000` | 单次检查的时间预算（函数硬上限 300s，留 20s 收尾）。重试深度随剩余 UP 数在预算内自适应分配，UP 多时不会跳过尾部 |
| `CHECK_POLITE_MIN_MS` | `2500` | 处理完一个 UP 主后的停顿下限，温和限速、降低风控概率 |
| `CHECK_POLITE_MAX_MS` | `4000` | 停顿上限（在 min~max 之间随机） |
| `CHECK_RETRY_MAX` | `5` | 单个 UP 主抓取失败后的最大尝试次数（含首次），连续失败这么多次才记为「失败」 |
| `CHECK_RETRY_WAIT_MS` | `10000` | 两次尝试之间的等待（毫秒），给风控一个冷却窗口 |
| `CHECK_RISK_BACKOFF_MS` | `12000` | 命中风控后、下一个 UP 之前额外等待的时间（毫秒）。风控是**按 IP 打分且命中后具有粘性**，继续密集请求会让整轮后面的 UP 一起失败 |
| `CHECK_RISK_BACKOFF_BUDGET_MS` | `48000` | 一轮里风控降温等待的总预算，避免把时间预算全耗在等待上 |
| `BILI_RISK_COOLDOWN_MS` | `60000` | 客户端侧的风控冷却期。冷却期内每个 UP 只探测前两个接口、且各只打一次，把外呼量压到最低 |

---

## 四、部署步骤

### 1. 准备代码仓库

把本项目根目录（`视频更新监控vercel/`）里的内容推到一个 GitHub 仓库。

### 2. 在 Vercel 导入项目

Vercel 会自动识别为 Next.js，构建命令 `next build`，无需改动。

### 3. 接入 Upstash Redis（**必做**）

Vercel 控制台 → 你的项目 → **Storage / Marketplace** → 选 **Upstash Redis** → Create。
创建后 `UPSTASH_REDIS_REST_URL` 和 `UPSTASH_REDIS_REST_TOKEN` 会**自动注入**到项目环境变量，不用手抄。

> 免费额度对「每 5 小时一次」的检查绰绰有余。

### 4. 配置环境变量

项目 → Settings → Environment Variables，至少加上 `DASHBOARD_TOKEN` 和 `CRON_SECRET`（可随机生成一串）。

### 5. 配置定时触发 —— ⚠️ 这一步最容易踩坑

**Vercel 原生 Cron 的频率限制：**

| 套餐 | 最少间隔 | 每 5 小时能否用原生 Cron |
|---|---|---|
| Hobby（免费） | **一天一次** | ❌ 不行，`0 */5 * * *` 会让**部署直接失败** |
| Pro | 每分钟一次 | ✅ 可以 |

所以分两种情况：

#### A. Pro / Enterprise 用户（最简单）

把 `vercel.cron.json` 重命名为 `vercel.json` 覆盖掉原文件，然后部署即可：

```json
{ "crons": [{ "path": "/api/cron/check", "schedule": "0 */5 * * *" }] }
```

`0 */5 * * *` = 每 5 小时的第 0 分钟触发（00:00 / 05:00 / 10:00 / 15:00 / 20:00）。

#### B. Hobby 用户（免费方案）

**保持默认的 `vercel.json`（不含 crons）**，用外部定时器每 5 小时打一次：

**① GitHub Actions —— 仓库里已经带好了，改一行就能用**

文件：`.github/workflows/check.yml`，把里面的
`MONITOR_URL: https://your-project.vercel.app` 改成你的真实域名，
再在仓库 **Settings → Secrets and variables → Actions** 里加一个 `CRON_SECRET`
（值要和 Vercel 里的环境变量一致；没设过 `CRON_SECRET` 就跳过这步）。

推上去之后，到仓库 **Actions** 页面点一次 `bili-check` → `Run workflow` 手动验证，
看到 `HTTP 200` 就说明通了，之后它会每 5 小时自动跑。

**② Upstash QStash —— 时间最准**

控制台 → QStash → Schedules → Create：
- URL：`https://你的域名.vercel.app/api/cron/check`
- Cron：`0 */5 * * *`
- Method：`POST`
- Header：`Authorization: Bearer <你的 CRON_SECRET>`

**③ cron-job.org 等任意定时服务** 同理，只要能按 5 小时发一个带鉴权头的请求就行。

> 外部定时器对 Hobby / Pro 都有效，而且时间比 Vercel 原生 Cron 更准
> （原生 Cron 的精度是「按小时 ±59 分钟」）。
>
> 配好后回到面板看一眼「上次检查」时间是否按 5 小时推进；如果长时间不更新，
> 面板会自动弹出一条黄色警告提醒你定时器没在工作。

### 6. 首次配置

部署完成后打开 `https://你的域名.vercel.app`：

1. 弹出「需要访问口令」→ 输入你设的 `DASHBOARD_TOKEN`
2. **设置** 页 → 填 UP 主列表（每行一个链接）
3. 填推送通道（每行一个地址，类型自动识别）
4. 点「**扫码登录 B站**」用手机扫码，自动填入 Cookie（**强烈建议**，见第七节）
5. 点「保存设置」→ 回到列表页点「**立即检查**」验证

---

## 四·补充：UP 主链接支持哪些写法

| 写法 | 示例 |
|---|---|
| 网页版空间 | `https://space.bilibili.com/482019617/upload/video` |
| 移动版空间 | `https://m.bilibili.com/space/482019617` |
| 无协议头 | `space.bilibili.com/482019617` |
| 纯 mid | `482019617`（**至少 4 位**）|
| `mid=` 写法 | `mid=482019617` |
| 备注名 + 链接 | `影视飓风 https://space.bilibili.com/946974` |
| b23.tv 短链 | `https://b23.tv/xxxxxx`（**保存设置时自动展开**）|
| YouTube @handle | `https://www.youtube.com/@Fatcat996/videos`（**保存时自动解析成频道 ID**）|
| YouTube 频道 ID | `https://www.youtube.com/channel/UCxxxx` 或直接 `UCxxxx` |

> YouTube 用的是频道官方 RSS（免 API Key），每 5 小时轮询完全够用；
> 注意 RSS 里**短视频和直播回放也算投稿**，发了也会推送。B站和 YouTube 链接可以混排，每行一个。
>
> ⚠️ YouTube 侧有两条实测踩过的坑，代码里已经处理：
> 1. **机房 IP 会撞上 Google 的 Cookie 同意页**（"Before you continue to YouTube"），
>    那个页面里没有任何频道 ID，会让 `@handle` 永远解析不出来 —— 现在所有 YouTube 请求都带上
>    `Cookie: CONSENT=YES+cb` 跳过它。
> 2. **官方 feed 会整段抽风**：实测同一个频道连着几小时全是 `404`（中间还夹过一次 `500`），过一阵又自己好。
>    所以抓最新视频是**三级降级**：`feed(channel_id)` → `feed(playlist_id=UU…)`（同一份 feed 的另一种 URL 形态）
>    → 抓频道页 `/videos` 取视频网格里第一条（标题用 oEmbed 补）。三条都挂才会记为失败。

- 以 `#` 开头的行按注释忽略；重复的 mid 会自动去重
- **解析失败的行不会被静默丢弃**：保存设置时面板会弹出黄色警告并列出具体是哪几行；检查时也会写进运行日志
- b23.tv 短链在**保存设置时**展开（这样状态页的「监控 UP 主」计数才准确），检查时还会再兜一次（覆盖保存时展开失败的情况）；实在展开不了就原样保留并提示

---

## 五、扫码登录是怎么工作的

桌面版靠常驻 `requests.Session` 保持会话；Serverless 无状态，所以拆成两个接口：

1. `POST /api/login/qr` → 向 B站要二维码，返回 `qrcode_key` + SVG（面板直接显示）
2. `GET /api/login/poll?key=...` → 面板每 2 秒轮询一次

**关键点**：登录成功时的 Cookie 直接出现在 **poll 响应本身的 `Set-Cookie` 里**，不依赖任何会话保持 —— 所以无状态环境下也能拿到。拿到后面板自动 `PUT /api/settings` 保存。

状态码含义：`0` 成功 / `86101` 未扫码 / `86090` 已扫码待确认 / `86038` 已过期。

---

## 六、API 一览

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/POST | `/api/cron/check` | 定时检查入口（cron 或外部定时器打这个） |
| POST | `/api/check` | 手动检查，返回完整快照 |
| GET | `/api/status` | 运行状态 + 监控列表 + 存储模式 |
| GET/PUT | `/api/settings` | 读取 / 保存设置（GET 不返回明文 Cookie） |
| GET/DELETE | `/api/history` | 更新记录 |
| GET/DELETE | `/api/logs` | 运行日志 |
| POST | `/api/test-push` | 用当前通道发一条测试消息 |
| POST | `/api/resolve-name` | 实时解析频道名称（设置页添加链接时显示用，命中缓存直接返回） |
| GET/POST/DELETE | `/api/published-mark` | 「已发布」标记：外部发布程序发布成功后回传视频 ID，面板「更新记录」显示【已发布】 |
| POST | `/api/published/add` | 「发布数据」页手动添加一条视频链接（服务端解析链接并自动抓标题） |
| GET/POST | `/api/published/done` | 「发布完成」回执：清空待发布列表；可顺带回传本次成败条数（面板顶部「最近发布」卡片） |
| GET/POST | `/api/published/report` | 「本次发布结果」上报：**只记录**成败条数（有失败时用，不清空列表） |
| POST | `/api/login/qr` | 生成登录二维码 |
| GET | `/api/login/poll` | 轮询扫码状态 |
| POST | `/api/ai-title` | 「AI标题」：给原标题，按指定风格改写并返回 5 条（≤30 字），KEY 从设置里读 |

鉴权：请求头 `Authorization: Bearer $CRON_SECRET` **或** `x-dashboard-token: $DASHBOARD_TOKEN`（也支持 `?token=`）。

---

## 六·补充：外部发布程序回传「已发布」

外部发布程序（头条号工具）**发布成功后**调一次接口回传视频 ID，面板「更新记录」里对应行标题前就会显示【已发布】。这是**持久**记录，不受「发布数据」清空 / 覆盖影响。

**视频 ID** = 更新记录里的 `bvid` 字段：B站是 BV 号（如 `BV1ZuYP6tEQx`），YouTube 是视频 ID。

```bash
# 打标记（单条）—— 最简写法，一行 GET 即可
curl "https://bili.cryes.com/api/published-mark?token=<DASHBOARD_TOKEN>&bvid=BV1ZuYP6tEQx"

# 打标记（批量，逗号分隔）
curl "https://bili.cryes.com/api/published-mark?token=<DASHBOARD_TOKEN>&ids=BV1xx,BV2xx"

# 或用 POST + JSON
curl -X POST "https://bili.cryes.com/api/published-mark?token=<DASHBOARD_TOKEN>" \
     -H "Content-Type: application/json" -d '{"bvids":["BV1xx","BV2xx"]}'

# 查询全部已标记的 ID
curl "https://bili.cryes.com/api/published-mark?token=<DASHBOARD_TOKEN>"
# → {"ok":true,"count":3,"ids":["BV1xx",...],"marks":{"BV1xx":"10-09 16:40"}}

# 取消标记（要重发某条时）
curl -X DELETE "https://bili.cryes.com/api/published-mark?token=<DASHBOARD_TOKEN>" \
     -H "Content-Type: application/json" -d '{"bvid":"BV1ZuYP6tEQx"}'
```

请求体字段兼容 `bvid` / `id` / `videoId`（单条）与 `bvids` / `ids`（数组或逗号分隔字符串）。

> Python 调用示例（与现有 `requests.get` 风格一致）：
> ```python
> import requests
> r = requests.get(
>     "https://bili.cryes.com/api/published-mark",
>     params={"token": "你的DASHBOARD_TOKEN", "bvid": bvid},
>     timeout=20,
>     proxies={"http": None, "https": None},   # 境内站点直连
> )
> ```

---

## 六·补充二：回传「本次发布结果」（面板顶部「最近发布」卡片）

面板顶部「存储」卡片右边有一张**最近发布**卡片，显示最近一次发布任务的**完成时间 / 成功几条 / 失败几条**。

数据由外部发布程序回传，两个入口：

| 场景 | 调哪个 | 行为 |
|---|---|---|
| **全部成功** | `/api/published/done` | 清空待发布列表（原有行为）+ 记录结果 |
| **有失败** | `/api/published/report` | **只记录**结果，列表保留以便下次补发 |

> 为什么要有两个：发布程序只在「全部成功」时才调 `done`（有失败时会保留列表），
> 所以失败条数只能靠 `report` 报上来。

```bash
# 全部成功（推荐：done 顺带把条数带上）
curl "https://bili.cryes.com/api/published/done?token=<DASHBOARD_TOKEN>&ok=3&fail=0&total=3"

# 有失败（不清空列表）
curl "https://bili.cryes.com/api/published/report?token=<DASHBOARD_TOKEN>&ok=3&fail=1&total=4"

# 或 POST + JSON（两个接口都支持）
curl -X POST "https://bili.cryes.com/api/published/report?token=<DASHBOARD_TOKEN>" \
     -H "Content-Type: application/json" -d '{"ok":3,"fail":1,"total":4,"note":"2 条标题被占用"}'
```

**参数名兼容**：成功 `ok` / `success` / `okCount`，失败 `fail` / `failed` / `failCount`，总数 `total` / `count`，
备注 `note`（可选）。`total` 不给会按 `ok + fail` 推断。

> **不传条数也能用**：`done` 只会在全部成功时被调用，所以缺省按
> 「成功数 = 清空前待发布列表里的条数、失败数 = 0」推断。
> 但**失败条数必须靠 `report` 报**，否则卡片里永远是 0。

结果只保留最新一条，存在 Redis 的 `bm:publishresult`（持久，不受「发布数据」清空影响）。

---

## 六·补充三：「AI标题」（AI 改写视频标题）

「更新记录 / 发布数据」里点「编辑」打开标题窗口，**保存按钮左边**有一个 **AI标题** 按钮：
点一下按指定风格改写当前标题，**一次给 5 条候选**（每条 ≤30 字），列在按钮上方，**点一条就替换到输入框**，再点保存即可。

### 配置

「设置」页 → **AI Key** 填进去（留空 = 不启用这个按钮，按钮点了会提示先配置）。
KEY 不会回传到前端，只显示打码后的样子（`wk-yLS6***99jG`）。

用的是 **Agnes AI**（OpenAI 兼容接口）：

| 项 | 值 |
|---|---|
| 接口 | `POST https://api.agnes-ai.cn/v1/chat/completions` |
| 鉴权 | `Authorization: Bearer <AI Key>` |
| 模型 | `agnes-3.0-flash` |

> 想换供应商/模型：设环境变量 `AI_BASE_URL` / `AI_MODEL` 即可，代码不用改。

### 提示词与风格

风格样例固定为：

```
三得利鸟井家族的财富密码，从大坂的小店到全球第三大烈酒帝国
```

即「**前半句用『的XX』点出悬念，后半句用『从…到…』给反差**」的句式。
提示词在 `src/lib/ai-title.ts` 的 `buildTitlePrompt()` / `STYLE_SAMPLE`，想换风格改那里。

模型返回的文本会经过清洗：去序号 / 引号 / markdown 粗体 → 丢掉超过 30 字的 → 去重 → 最多取 5 条。
所以即使模型不听话（带序号、超长），前端拿到的也一定是干净的候选列表。

---

## 七、注意事项（重要，决定它能不能稳定跑）

### 1. ⚠️ Vercel 的 IP 是云厂商 IP，B站风控会更严

这是**最需要提前知道**的一点。桌面版在你自己家宽带上跑，风控相对宽松；Vercel 的出口 IP 是 AWS/Cloudflare 机房 IP，B站对这类 IP 的投稿接口（`x/space/wbi/arc/search`）拦截率明显更高。

**缓解办法（按优先级）：**
1. **一定要填 Cookie**（面板里扫码登录，或手填 `SESSDATA; buvid3; ...`）—— 这是最有效的
2. **Cookie 不用频繁重填**：登录态 `SESSDATA` 是长期有效的。
   只有 `bili_ticket`（浏览器会自动续签的短命凭据，约 3 天）会随复制出来的 Cookie 一起"冻住"而逐渐过期 ——
   但**实测它不是风控的主因**：拿「有效 ticket」和「人为改成过期值」做对照，各 3 次请求全部 `code=0` 成功。
   程序检测到它过期时只会在日志里给一条**低优先级提示**，不用急着换
   （续签接口 `GenWebTicket` 的 `key_id` 会轮换，服务端没法稳定自动续签）
3. 代码本身已内置三级降级：投稿列表被拦 → 自动切「空间动态」接口 → 再不行切 RSSHub
4. 内置「接口记忆」：记住上次成功的接口，下轮优先用它，**避免反复去撞已被风控的接口**（这本身会加重风控）
5. 相邻 UP 主之间有 2.5~4s 随机停顿；**失败路径同样停顿**（早期实现失败后直接继续，
   连续失败的 UP 会挤成一串密集请求，正是风控最容易升级的时候）
6. **命中风控立刻降温**：`-352` 是**按 IP 打分**的，一旦连续命中就具有粘性 ——
   实测连续两次 `-352` 之后，哪怕签名和指纹都完全正确的请求也会持续被拦。
   所以命中后会暂停 12s（每轮最多 48s），且每个接口只打一次、不再原地重试
7. **RSSHub 熔断**：公共实例 `rsshub.app` 实测 403 率极高，连续失败 5 次后冷却 1 小时不再请求
8. 如果长期失败，可考虑 Pro 的「Static IP」功能固定出口 IP

> ⚠️ 关于设备指纹：程序**不会覆盖**你 Cookie 里自带的 `buvid3 / buvid4 / _uuid / b_lsid / b_nut`。
> 这些字段和 `SESSDATA` 是同一套「设备 + 会话」指纹，早期实现每轮用随机值覆盖它们，
> 等于「已登录的会话 + 每轮都换的陌生设备」，反而更容易被判风控。
> 没有填 Cookie 时（匿名模式）才会自己生成，并把生成的指纹持久化到 Redis，保证跨轮稳定。

### 2. Serverless 无状态 —— 必须配 Redis

不配 Redis 时程序会退化为**进程内内存**（面板顶部会显示黄色警告），
后果是：状态每次丢失 → 每轮都当成「首次监控」→ **同一条最新视频会被反复记进更新记录、反复推送**，历史和日志也会乱。
本地开发可以用内存模式，线上必须配 Redis。

### 3. 函数执行时长

`vercel.json` 里已设 `maxDuration: 300`（Hobby 上限）。
代码里还有一层**时间预算**保护（默认 280s）：快到点时会提前收工，把剩余 UP 主标为「等待中」下轮再查，**不会因为超时把整轮结果丢掉**。失败重试的深度也会随剩余时间和 UP 数自适应收缩，保证预算内每个 UP 至少被检查一次。
UP 主特别多（比如 50+）时，Pro 用户可把 `maxDuration` 提到 800 并调大 `CHECK_TIME_BUDGET_MS`。

### 4. 并发锁

`/api/cron/check` 和手动「立即检查」可能撞车。代码用 Redis 的 `SET NX` 加了一把 15 分钟的锁，
后到的一次会直接返回「另一次检查正在进行中」，**避免重复推送**。

### 5. 冷启动

长时间无调用后首次触发会多几百毫秒（函数冷启动），对「每 5 小时一次」的场景完全无影响。

### 6. 时间显示

Vercel 默认时区是 UTC。代码里的时间格式化（`fmtTs` / `fmtClock`）已按 **东八区 (+480 分钟)** 处理，面板上显示的是北京时间。

### 7. 免费额度

「每 5 小时一次」= 每天约 5 次调用，每月约 145 次。
Vercel Hobby 每月 100 万次函数调用、Upstash 免费层每天 1 万次命令 —— 用量完全可以忽略。

---

## 八、本地开发

```bash
cd 视频更新监控vercel    # 换成你自己的目录名
npm install
cp .env.example .env.local     # 不填 Redis 也能跑，会用内存模式
npm run dev                    # http://localhost:3000
```

跑测试（不联网）：

```bash
npm test          # 核心逻辑 58 项 + 推送通道 16 项
npm run test:lib  # 只跑核心逻辑
npm run test:push # 只跑推送通道
```

---

## 九、故障排查

| 现象 | 原因 / 处理 |
|---|---|
| 部署失败，报 `Hobby accounts are limited to daily cron jobs` | 你在 Hobby 套餐用了 `0 */5 * * *`。改用默认 `vercel.json`（无 crons）+ 外部定时器，或升级 Pro |
| 面板顶部黄色警告「未配置外部存储」 | 没接 Upstash Redis，或环境变量没生效。检查 `UPSTASH_REDIS_REST_URL` |
| 状态一直「尚未运行」 | 定时器没打进来。手动点「立即检查」验证接口通不通；检查 cron/外部定时器配置 |
| 日志里全是 `HTTP 412 风控拦截` / `-352` | 云 IP 被拦（**按 IP 打分、命中后具有粘性**）。先确认「设置」里已填 Cookie；仍频繁失败就是机房 IP 的请求量问题 —— 已内置降速/降温/熔断，通常能压到可接受范围。`bili_ticket` 过期**不是**主因，不用为此反复重填 Cookie |
| 更新记录里每轮都重复出现同一条视频 | 大概率是存储没生效（每轮状态都丢 → 每轮都当成「首次监控」）。确认面板顶部「存储」显示 **Redis** |
| 推送测试失败 | 用「测试推送」按钮看具体错误；Bark 地址要形如 `https://api.day.app/你的Key` |
| 收到重复通知 | 不该发生（有并发锁 + seen 去重）。若出现，把日志发出来排查 |

---

## 十、与桌面版共存

两套代码互不影响：桌面版是 `../bili_monitor.py`，本目录是独立的 Node 项目。
你可以只用其中一个，也可以两个都跑（各自维护自己的状态）。
