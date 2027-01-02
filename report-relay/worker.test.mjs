import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.mjs";
const report = "Decky POE Launcher test\n오류";
const env = {
  DISCORD_WEBHOOK: "https://discord.com/api/webhooks/123/mock",
  REPORT_LIMIT: { limit: async () => ({ success: true }) },
  TOTAL_LIMIT: { limit: async () => ({ success: true }) },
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

async function failure(response, status, body = {}, retry = null) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Retry-After"), retry);
  assert.deepEqual(await response.json(), { ok: false, status: 0, code: 0, ...body });
}

test("a shared allowance stops forwarding and ignores invalid reports", async (t) => {
  const fn = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  let left = 2;
  const keys = [];
  const TOTAL_LIMIT = {
    limit: async ({ key }) => {
      keys.push(key);
      return { success: left-- > 0 };
    },
  };
  assert.equal((await send("x", { TOTAL_LIMIT })).status, 400);
  assert.equal((await send(report, { TOTAL_LIMIT })).status, 200);
  assert.equal((await send(report, { TOTAL_LIMIT })).status, 200);
  await failure(await send(report, { TOTAL_LIMIT }), 429, {}, "60");
  assert.deepEqual(keys, ["all", "all", "all"]);
  assert.equal(fn.mock.callCount(), 2);
});

test("a missing or failing limiter gives a fixed reply without details", async (t) => {
  const fn = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const broken = { limit: async () => { throw Error("internal detail"); } };
  for (const name of ["REPORT_LIMIT", "TOTAL_LIMIT"])
    for (const limiter of [undefined, broken, { limit: async () => undefined }])
      await failure(await send(report, { [name]: limiter }), 503, {}, "60");
  assert.equal(fn.mock.callCount(), 0);
});

test("upstream errors, limits and timeouts follow one contract", async (t) => {
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply());
  const json = (status, body, headers) => () => Response.json(body, { status, headers });
  for (const [next, status, body, retry] of [
    [json(429, { code: 20028, message: "private" }, { "Retry-After": "7.2" }), 429, { status: 429, code: 20028 }, "8"],
    [json(429, {}, { "Retry-After": "999999999" }), 429, { status: 429 }, "60"],
    [json(404, { code: 10015, message: "private" }), 502, { status: 404, code: 10015 }, null],
    [json(500, { code: "text" }), 502, { status: 500 }, "60"],
    [() => new Response("<html>", { status: 503 }), 502, { status: 503 }, "60"],
    [() => { throw new DOMException("private", "TimeoutError"); }, 502, {}, "60"],
  ]) {
    reply = next;
    await failure(await send(report), status, body, retry);
  }
});

test("rejected requests share the same failure body", async () => {
  await failure(await worker.fetch(new Request("https://test.invalid/report"), env), 404);
  await failure(await send(report, { DISCORD_WEBHOOK: "https://example.invalid/x" }), 503);
  await failure(await worker.fetch(new Request("https://test.invalid/report", { method: "POST", body: "x" }), env), 415);
  await failure(await worker.fetch(new Request("https://test.invalid/report", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{" }), env), 400);
});
