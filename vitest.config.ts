import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 固定时区，避免跨零点日期逻辑随机器时区漂移
    env: {
      TZ: "Asia/Shanghai",
    },
  },
});
