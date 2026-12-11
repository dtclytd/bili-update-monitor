import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "B站更新监控",
  description: "B站 UP主更新监控 —— 定时检查 + 多通道推送",
  // favicon.ico 里含 16/32/48/64/128/256 六个尺寸，声明成 any 才不会让高分屏
  // 被 Next 默认的 sizes="16x16" 误导去用最小那张（会糊）
  icons: {
    icon: [{ url: "/favicon.ico", type: "image/x-icon", sizes: "any" }],
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
