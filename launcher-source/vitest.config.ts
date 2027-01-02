import { configDefaults, defineConfig } from "vitest/config";

// These call the official forums, patch servers and GitHub. Run them on
// purpose with `npm run test:live`, never as part of the default tests.
const liveTests = [
  "src/main/tests/NewsService.integration.test.ts",
  "src/main/tests/masterSocket.integration.test.ts",
  "src/main/services/ChangelogService.integration.test.ts",
];
const live = process.env.POE_LIVE_TESTS === "1";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    ...(live
      ? { include: liveTests }
      : { exclude: [...configDefaults.exclude, ...liveTests] }),
  },
  define: {
    // Keep the same names as vite.config.mts. Tests never reach a real relay.
    __REPORT_RELAY__: JSON.stringify(""),
    __APP_VERSION__: JSON.stringify("0.0.0-test"),
    __APP_AUTHOR_EMAIL__: JSON.stringify("test@example.com"),
    __APP_HASH__: JSON.stringify("test-hash"),
    __APP_GUID__: JSON.stringify("test-guid"),
    __PRODUCT_NAME__: JSON.stringify("Test Product"),
  },
});
