// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { makoEvidence } from "../game/opti-diagnostics";
import {
  beginReportRun,
  observeClient,
  reportScript,
} from "../game/report-session";
import {
  readScriptLog,
  startScriptLog,
  stopScriptLog,
  type ScriptLog,
} from "../game/script-log";

// Removing an open file can succeed on Linux. Check the actual handles too.
const handles = vi.hoisted(() => [] as fs.FileHandle[]);
vi.mock("node:fs/promises", async (load) => {
  const real = await load<typeof fs>();
  return {
    ...real,
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      handles.push(handle);
      return handle;
    },
  };
});

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-script-"));
  file = path.join(dir, "launcher.log");
});

afterEach(async () => {
  const leaked = handles.splice(0).filter((handle) => handle.fd !== -1);
  await Promise.all(leaked.map((handle) => handle.close()));
  await fs.rm(dir, { recursive: true, force: true });
  expect(leaked).toHaveLength(0);
});

async function begin(previous?: ScriptLog) {
  const log = startScriptLog(previous, file);
  await log.start;
  return log;
}

async function stop(log: ScriptLog) {
  stopScriptLog(log);
  await log.end;
}

it("does not poll or hold an open log during gameplay and survives process handoff", async () => {
  await fs.writeFile(file, "old\n");
  vi.useFakeTimers();
  try {
    await beginReportRun(dir, "POE2", "Kakao", file);
    observeClient("POE2", "Kakao", 1, true);
    await fs.appendFile(file, "bootstrap\n");
    observeClient("POE2", "Kakao", 1, false);
    await reportScript(dir, "POE2", "Kakao");
    observeClient("POE2", "Kakao", 2, true);
    await fs.appendFile(file, "game\n");
    const opens = handles.length;
    await vi.advanceTimersByTimeAsync(75000);
    expect(vi.getTimerCount()).toBe(0);
    expect(handles.length).toBe(opens);
    expect(handles.every((handle) => handle.fd === -1)).toBe(true);
    observeClient("POE2", "Kakao", 2, false);
    expect((await reportScript(dir, "POE2", "Kakao")).text).toBe(
      "bootstrap\ngame\n",
    );
  } finally {
    vi.useRealTimers();
  }
});

it("keeps POE2 and POE1 separate across stops and a relaunch, starting without a log", async () => {
  const poe2 = await begin();
  await fs.appendFile(file, "POE2 첫 실행\n");
  await stop(poe2);
  await fs.appendFile(file, "idle\n");
  await stop(poe2);

  const poe1 = await begin(poe2);
  await fs.appendFile(file, "POE1 플레이\n");
  expect((await readScriptLog(poe1)).text).toBe("POE1 플레이\n");
  await stop(poe1);
  const again = await begin(poe1);
  await fs.appendFile(file, "POE2 재실행\n");
  expect((await readScriptLog(poe2)).text).toBe("POE2 첫 실행\n");
  expect((await readScriptLog(poe1)).text).toBe("POE1 플레이\n");
  expect((await readScriptLog(again)).text).toBe("POE2 재실행\n");
  expect(handles.length).toBeGreaterThan(0);
});

it("closes a failed POE1 launch at the next POE2 start without a process stop", async () => {
  await fs.writeFile(file, "older launcher\n");
  const failed = await begin();
  await fs.appendFile(file, "POE1: error 32\n");
  const next = await begin(failed);
  await fs.appendFile(file, "POE2: started\n");
  expect((await readScriptLog(failed)).text).toBe("POE1: error 32\n");
  expect((await readScriptLog(next)).text).toBe("POE2: started\n");
});
it.each([0, 300000])(
  "never includes a partial command carried over from before launch (%i bytes of output)",
  async (length) => {
    await fs.writeFile(file, "spawnargs: --kakao ");
    const log = await begin();
    await fs.appendFile(
      file,
      "Bluejay ENOSPC\n[ERROR] genuine failure\n" + ".".repeat(length) + "\n",
    );
    const { text } = await readScriptLog(log);
    expect(text).toContain("genuine failure");
    expect(text).not.toMatch(/Bluejay|ENOSPC/);
  },
);

it.each(["\n", " "])("handles a tail starting immediately after %j", async separator => {
  const log = await begin();
  const tail = "error 32\nnext line\n".padEnd(192 * 1024, ".");
  await fs.writeFile(file, "x".repeat(70000) + separator + tail);
  const { text } = await readScriptLog(log);
  expect(text.includes("error 32")).toBe(separator === "\n");
  expect(text.includes("next line")).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(256 * 1024);
});

it("recovers a short script read without including a later game's logs", async () => {
  const log = await begin();
  await fs.writeFile(file, "POE2: error 32\n");
  await stop(log);
  await fs.appendFile(file, "POE1: error 11\n");
  const open = fs.open;
  const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce((...parameters: unknown[]) => {
      parameters[2] = 3;
      return Reflect.apply(read, handle, parameters);
    });
    return handle;
  });
  try {
    expect((await readScriptLog(log)).text).toBe("POE2: error 32\n");
  } finally {
    spy.mockRestore();
  }
});

it("retains early MAKO and late errors within 256 KiB even after another game appends", async () => {
  const log = await begin();
  const init =
    "MAKO Renderer: mako-fg operation=context-open width=1280 height=800 outputs=2\n";
  await fs.appendFile(file, init + "가".repeat(110000) + "\nPOE2: error 32\n");
  await stop(log);
  await fs.appendFile(file, "POE1: error 11\n");
  const { text } = await readScriptLog(log);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(256 * 1024);
  expect(makoEvidence(text)[0]).toContain("1280×800");
  expect(text).toContain("POE2: error 32");
  expect(text).not.toMatch(/POE1|가|\uFFFD/);
});

it.each(["truncate", "replace", "rewrite"])(
  "does not attribute other data to a completed game after %s",
  async (change) => {
    const log = await begin();
    await fs.appendFile(file, "POE2: error 32\n");
    await stop(log);
    if (change === "replace") await fs.rename(file, file + ".old");
    await fs.writeFile(
      file,
      change === "truncate" ? "POE1\n" : "POE1: error 11\n",
    );
    expect((await readScriptLog(log)).text).toBe("");
  },
);

it("rejects an active log if its initial bytes were overwritten and it grew again", async () => {
  await fs.writeFile(file, "prefix\n");
  const log = await begin();
  await fs.writeFile(file, "other content\nPOE1: error 11\n");
  expect((await readScriptLog(log)).text).toBe("");
});
