import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  // 宿主 origin 的根就是 app/，用绝对 base 才能在任意 history 路由下加载资源。
  base: "/",
  plugins: [vue()],
});
