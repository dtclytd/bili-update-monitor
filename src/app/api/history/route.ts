// 更新记录：查看 / 清空 / 编辑标题
//
// DELETE 不带请求体 = 整表清空；带 { keys: [...] } = 只删选中的行
// （key = `${ts}|${bvid || url || title}`，与面板 histKey 同式）。
// 被删的行若已在发布数据里，同步从发布 JSON 移除，保持两处一致。
// POST { key, title } = 人工修改某行的标题；若该行已在发布数据里，同步更新其标题。

import { authorize, unauthorized } from "@/lib/auth";
import { fmtTs } from "@/lib/config";
import {
  clearHistory,
  editHistoryTitle,
  getHistory,
  getPublished,
  getPublishedMarks,
  removeHistory,
  savePublished,
} from "@/lib/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);
  const [items, marks] = await Promise.all([getHistory(), getPublishedMarks()]);
  // published：已被外部发布程序标记过「已发布」的视频 ID 列表（面板据此显示【已发布】）
  return Response.json({ ok: true, items, published: Object.keys(marks) });
}

export async function DELETE(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  if (Array.isArray(body?.keys) && body.keys.length) {
    const removedItems = await removeHistory(body.keys.map(String));
    let pruned = 0;
    if (removedItems.length) {
      const pub = await getPublished();
      if (pub.videos.length) {
        // 标题可能被人工改过：发布数据里存的是 title_edit，所以两种标题都要纳入匹配，
        // 否则编辑过标题的记录删掉后，发布数据里对应的那条会残留、且无法再从界面删除
        const dead = new Set<string>();
        for (const h of removedItems) {
          dead.add(`${h.ts}|${h.title}`);
          if (h.title_edit) dead.add(`${h.ts}|${h.title_edit}`);
        }
        const videos = pub.videos.filter((v) => !dead.has(`${v.time}|${v.title}`));
        if (videos.length !== pub.videos.length) {
          await savePublished({
            updatedAt: fmtTs(Date.now() / 1000),
            count: videos.length,
            videos,
          });
          pruned = pub.videos.length - videos.length;
        }
      }
    }
    return Response.json({ ok: true, removed: removedItems.length, pruned });
  }
  await clearHistory();
  return Response.json({ ok: true, cleared: true });
}

export async function POST(req: Request) {
  const a = authorize(req);
  if (!a.ok) return unauthorized(a);

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const key = String(body?.key || "");
  if (!key) return Response.json({ ok: false, error: "缺少 key" }, { status: 400 });

  const { item, prevEdit } = await editHistoryTitle(key, String(body?.title ?? ""));
  if (!item) {
    return Response.json({ ok: false, error: "记录不存在（可能已被清空）" }, { status: 404 });
  }

  // 该行若已在发布数据里，同步更新其标题。匹配三种形态：原标题 / 上次已同步的修改值 / 本次新值
  // （还原时发布数据里还停留在上次同步的修改值，必须靠 prevEdit 才能找回来）
  let synced = false;
  const pub = await getPublished();
  if (pub.videos.length) {
    const matchSet = new Set(
      [item.title, item.title_edit || "", prevEdit].filter(Boolean)
    );
    const videos = pub.videos.map((v) => {
      if (v.time === item.ts && matchSet.has(v.title)) {
        synced = true;
        return { ...v, title: item.title_edit || item.title };
      }
      return v;
    });
    if (synced) await savePublished({ ...pub, videos });
  }

  return Response.json({ ok: true, item, synced });
}
