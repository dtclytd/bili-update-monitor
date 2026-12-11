/** @type {import('next').NextConfig} */
const nextConfig = {
  // 构建时不因 lint 失败而中断（保证部署稳定）
  eslint: { ignoreDuringBuilds: true },
  // 这些包只在服务端用，避免被打进客户端 bundle
  serverExternalPackages: ["qrcode"],
};

export default nextConfig;
