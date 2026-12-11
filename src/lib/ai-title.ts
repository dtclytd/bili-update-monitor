// AI 标题改写（Agnes AI，OpenAI 兼容接口）
//
// 文档：https://www.agnes-ai.cn/zh-Hans/docs/agnes-30-flash
//   POST https://api.agnes-ai.cn/v1/chat/completions
//   Authorization: Bearer <API_KEY>
//   model: agnes-3.0-flash
//   取回文本：choices[0].message.content
//
// 这里只负责「提示词 + 调用 + 结果清洗」，KEY 从设置里读（settings.ai_key）。

/** 接口地址与模型（可用环境变量覆盖，方便以后换供应商） */
export const AI_BASE_URL = process.env.AI_BASE_URL || "https://api.agnes-ai.cn/v1";
export const AI_MODEL = process.env.AI_MODEL || "agnes-3.0-flash";

/** 单条标题上限（字符数，含标点；用户要求不超过 30 个汉字） */
export const TITLE_MAX_CHARS = 30;
/**
 * 单条标题的**下限**。
 *
 * ⚠️ 这个下限是必须的：提示词里只写「不超过 30」时，模型会保守地写到 20 出头，
 *    白浪费一大截长度预算。给一个区间（26~30）它才会往写满的方向靠。
 */
export const TITLE_MIN_CHARS = 28;
/** 一次生成几条 */
export const TITLE_COUNT = 5;

/**
 * 风格样例 —— 用户指定的那条标题。
 * 想换风格改这一行就行（或者告诉我，我把它做成设置项）。
 */
export const STYLE_SAMPLE = "三得利鸟井家族的财富密码，从大坂的小店到全球第三大烈酒帝国";

/**
 * 组装提示词。
 *
 * @param strictCap 兜底档。第一次没凑够条数时再用 —— 通常是因为模型为了写长而写超了 30，
 *   超长的会被清洗层丢掉（实测偶发：某一轮 8 条里 6 条 31~32 字，最后只剩 2 条可用）。
 *   这一档把「不得超过上限」重申成最高优先级：宁可短两三个字，也绝不允许超，超了等于白写。
 *
 * 设计思路（实测有效）：
 * 1. 先给**具体样例**而不是抽象描述 —— 模型的句式模仿能力远强于理解"风格"这种抽象词；
 * 2. 把样例拆成可执行的「前半句 X，后半句 Y」结构，让它知道该模仿哪一部分；
 * 3. 明确禁止问号/感叹号/标题党词，否则很容易写成「震惊体」；
 * 4. 长度要求写在**最后**并给成硬性数字 + 下限，比只写「不超过 30」更容易往写满靠；
 * 5. 要求「几条角度各不相同」，否则几条会长得几乎一样（实测不加这句会全是同一个句式）。
 */
export function buildTitlePrompt(
  title: string,
  count = TITLE_COUNT,
  strictCap = false
): { system: string; user: string } {
  const system =
    "你是中文短视频标题编辑，擅长把视频标题改写成「商业故事」风格的吸睛标题。" +
    "你只输出标题本身，从不解释、不评论、不加序号。";

  const min = strictCap ? TITLE_MAX_CHARS - 6 : TITLE_MIN_CHARS;

  const user = `请参考下面这条标题的句式与风格（它本身是 29 个字符）：
${STYLE_SAMPLE}

风格要点：
1. 前半句用「的XX」点出核心悬念（如"财富密码"），后半句用「从…到…」给出反差或格局
2. 具体、有画面感，带数字 / 地域 / 身份这类硬信息
3. 不用问号、不用感叹号，不用"震惊""揭秘""万万没想到"这类标题党词

把下面这个视频标题改写成 ${count} 个新标题：
${title}

硬性要求：
1. **每条长度 ${min}~${TITLE_MAX_CHARS} 个字符（含标点）**。
   写完逐条数一遍字数：不足 ${min} 个的，补充具体信息（数字 / 时间跨度 / 身份 / 结局）补到 ${min} 个以上${
  strictCap
    ? `。⚠️ 上一次有候选因为写超过 ${TITLE_MAX_CHARS} 个字被直接丢弃、等于白写 —— 宁可少写两三个字，也绝对不要超过 ${TITLE_MAX_CHARS} 个`
    : `，但**绝对不要超过 ${TITLE_MAX_CHARS} 个**`
}。不要用"非常""令人"这类空话凑字数。
2. 保留原视频的核心信息（人名、品牌、事件），并**把原标题里的数字和时间（年龄 / 金额 / 年限 / 年份）全部写进标题**。
   字数不够时可以补充与主题相符的描述来凑长度 —— 但**不要加与视频无关的专有名词**。
3. ${count} 条之间角度要各不相同（有的偏重反差、有的偏重数字、有的偏重人物、有的偏重结局）
4. 只输出 ${count} 行标题，每行一条；不要序号、不要引号、不要任何解释`;

  return { system, user };
}
/** 去掉序号、项目符号、包裹的引号、markdown 粗体 */
function cleanLine(s: string): string {
  return s
    .replace(/\*\*/g, "")
    .replace(/^\s*(?:\d+\s*[.、)）]|[-*•·])\s*/, "")
    .replace(/^\s*["'“”「『《]+/, "")
    .replace(/["'“”」』》]+\s*$/, "")
    .trim();
}

/**
 * 把模型返回的文本清洗成标题数组。
 * 规则：按行切 → 去序号/引号 → 丢掉超长和重复的 → 最多取 count 条。
 * 导出是为了能单测（模型输出格式不可控，这层必须有兜底）。
 */
export function parseTitles(raw: string, count = TITLE_COUNT): string[] {
  const src = raw || "";
  let lines = src
    .split(/\r?\n/)
    .map(cleanLine)
    .filter(Boolean);

  // 兜底：模型偶尔把多条挤在一行用「1. 2. 3.」分隔
  if (lines.length <= 1 && count > 1) {
    const alt = src
      .split(/(?:^|\s)\d+\s*[.、)）]\s*/)
      .map(cleanLine)
      .filter(Boolean);
    if (alt.length > lines.length) lines = alt;
  }

  const out: string[] = [];
  for (const s of lines) {
    if ([...s].length > TITLE_MAX_CHARS) continue; // 超长直接丢（用户要求 ≤30）
    if (out.includes(s)) continue; // 去重
    out.push(s);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * 从候选里挑出最长的 n 条（保持原有相对顺序）。
 *
 * 为什么要这一步：用户希望标题**尽量写满 30 字**，但模型对「26~30」这种区间并不敏感
 * —— 实测同一提示词下平均长度在 24~26 之间抖动。与其反复调提示词，不如**多要几条备选、
 * 再挑最长的**，这样结果是确定性的，不受模型当天心情影响。
 */
export function pickLongest(list: string[], n: number): string[] {
  if (list.length <= n) return list;
  const picked = list
    .map((s, i) => ({ i, len: [...s].length }))
    .sort((a, b) => b.len - a.len) // 长的优先
    .slice(0, n)
    .map((x) => x.i)
    .sort((a, b) => a - b); // 还原模型给的先后顺序
  return picked.map((i) => list[i]);
}

export interface AiTitleOptions {
  apiKey: string;
  title: string;
  count?: number;
  timeoutMs?: number;
  baseUrl?: string;
  model?: string;
}

/** 调 AI 生成标题；失败抛异常（错误信息可直接展示给用户） */
export async function generateTitles(
  o: AiTitleOptions
): Promise<{ titles: string[]; raw: string }> {
  const count = o.count ?? TITLE_COUNT;
  // 多要 3 条备选：模型长度不稳定，最后挑最长的那 count 条
  const ask = count + 3;
  /** 单次请求超时。两次最多 2×22=44s，要留够路由 maxDuration=60 的余量 */
  const timeoutMs = o.timeoutMs ?? 22000;

  let candidates: string[] = [];
  let lastRaw = "";
  let lastErr = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    // 第一次尽量往写长要；上一次没凑够（多半是写超 30 被清洗掉）时，
    // 第二次切到兜底档：宁可短一点也绝不许超，保证能凑够条数
    const { system, user } = buildTitlePrompt(o.title, ask, attempt > 1);

    try {
      const r = await fetch(`${(o.baseUrl || AI_BASE_URL).replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${o.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: o.model || AI_MODEL,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          temperature: 1.0,
          max_tokens: 1000,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await r.text();
      lastRaw = text;
      if (!r.ok) {
        lastErr = `AI 接口 HTTP ${r.status}：${text.slice(0, 160)}`;
      } else {
        let j: any;
        try {
          j = JSON.parse(text);
        } catch {
          throw new Error(`AI 接口返回的不是 JSON：${text.slice(0, 120)}`);
        }
        if (j?.error) {
          const m = j.error?.message || JSON.stringify(j.error);
          throw new Error(`AI 接口报错：${String(m).slice(0, 160)}`);
        }
        lastRaw = String(j?.choices?.[0]?.message?.content ?? "");
        const got = parseTitles(lastRaw, ask);
        if (got.length > candidates.length) candidates = got;
      }
    } catch (e) {
      lastErr = String((e as Error)?.message || e);
    }

    if (candidates.length >= count) break; // 够了，不再多打一次
  }

  if (!candidates.length) {
    throw new Error(
      lastErr || `AI 没返回可用的标题（原始返回：${lastRaw.slice(0, 120) || "空"}）`
    );
  }
  return { titles: pickLongest(candidates, count), raw: lastRaw };
}
