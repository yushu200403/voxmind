/**
 * web-ui 构建/开发配置。开发期 /api 代理到本机控制面（127.0.0.1:7860，含 WS）。
 * @doc docs/11-web-ui-api.md#111-控制面组成
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": { target: "http://127.0.0.1:7860", ws: true },
    },
  },
});
