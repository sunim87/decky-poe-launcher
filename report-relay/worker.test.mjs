import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.mjs";
const report = "Decky POE Launcher test\n오류";
const env = {
  DISCORD_WEBHOOK: "https://discord.com/api/webhooks/123/mock",
  REPORT_LIMIT: { limit: async () => ({ success: true }) },
};
const send = (value, overrides = {}) =>
  worker.fetch(
    new Request("https://test.invalid/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ report: value }),
    }),
    { ...env, ...overrides },
  );
test("sends a text attachment to the configured destination", async (t) => {
  const fn = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "mock" }),
  );
  assert.equal((await send(report)).status, 200);
  const [url, { body, redirect }] = fn.mock.calls[0].arguments;
  assert.equal(redirect, "manual");
  assert.equal(url, env.DISCORD_WEBHOOK + "?wait=true");
  assert.equal(await body.get("files[0]").text(), report);
  assert.deepEqual(
    JSON.parse(body.get("payload_json")).allowed_mentions.parse,
    [],
  );
});
test("limits invalid input before contacting Discord", async (t) => {
  const fn = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 500 }),
  );
  assert.equal((await send(report, { DISCORD_WEBHOOK: "" })).status, 503);
  assert.equal(
    (
      await send(report, {
        REPORT_LIMIT: { limit: async () => ({ success: false }) },
      })
    ).status,
    429,
  );
  assert.equal((await send("x")).status, 400);
  assert.equal((await send("x".repeat(17000))).status, 413);
  assert.equal(fn.mock.callCount(), 0);
  assert.equal((await send(report)).status, 502);
});
