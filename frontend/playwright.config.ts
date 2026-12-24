import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  workers: 1,
  timeout: 30000,
  use: {
    channel: process.env.OMNI_BROWSER || "msedge",
    baseURL: "http://127.0.0.1:18767",
    viewport: { width: 1366, height: 900 },
  },
  webServer: {
    command:
      process.platform === "win32"
        ? ".venv\\Scripts\\python.exe -m backend.tests.browser_server"
        : ".venv/bin/python -m backend.tests.browser_server",
    cwd: "..",
    url: "http://127.0.0.1:18767",
    reuseExistingServer: false,
  },
});
