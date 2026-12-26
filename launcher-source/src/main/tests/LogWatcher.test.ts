// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { EventType, type AppContext } from "../events/types";
import { beginReportRun } from "../game/report-session";
import { LogWatcher } from "../services/LogWatcher";
import * as cursor from "../utils/log-cursor";
import { getGameInstallPath } from "../utils/registry";

vi.mock("../utils/registry", () => ({ getGameInstallPath: vi.fn() }));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
    error() {}
  },
}));

const context = { getConfig: () => false } as unknown as AppContext;
const client = {
  pid: 91,
  name: "PathOfExile_KG.exe",
  gameId: "POE2",
  serviceId: "Kakao Games",
} as const;
const start = () => eventBus.emit(EventType.PROCESS_START, context, client);
const marker = "***** KAKAO LOG FILE OPENING *****\n";
const started = "[STARTUP] Game in 4.5 seconds\n";
const area = '2026/12/14 16:39:29 8820184 2caa05ff [DEBUG Client 1234] Generating level 47 area "G4_3_1" with seed 93901128\r\n';
let dir: string;
let file: string;
let watcher: LogWatcher;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-watch-"));
  await fs.mkdir(path.join(dir, "logs"));
  file = path.join(dir, "logs/KakaoClient.txt");
  vi.mocked(getGameInstallPath).mockResolvedValue(dir);
  watcher = new LogWatcher(context);
  watcher.init();
  vi.spyOn(eventBus, "emit");
});
afterEach(async () => {
  await watcher.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

it.each(["EBUSY", "EAGAIN"])("recovers from a transient %s without extending the startup timer", async code => {
  await fs.writeFile(file, marker);
  await start();
  const read = vi.spyOn(cursor, "readLogUpdate");
  read.mockRejectedValueOnce(Object.assign(new Error("rotating"), { code }));
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, started);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(EventType.LOG_GAME_STARTUP, context,
    expect.objectContaining({ pid: client.pid }));
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["EBUSY", "EAGAIN"])("stops after the original deadline on persistent %s", async code => {
  await fs.writeFile(file, marker);
  await start();
  vi.spyOn(cursor, "readLogUpdate").mockRejectedValue(Object.assign(new Error("rotating"), { code }));
  await vi.advanceTimersByTimeAsync(31000);
  expect(vi.getTimerCount()).toBe(0);
  expect(watcher["isMonitoring"]).toBe(false);
});

it("ignores prior launch logs and stops the patch timer on current startup", async () => {
  await fs.writeFile(file, marker + started);
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.anything(),
  );
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, marker + started);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.objectContaining({ pid: client.pid, startupTime: 4.5 }),
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("stops patch reads after entering a POE2 area without reporting a synthetic startup", async () => {
  await fs.writeFile(file, marker + area);
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, marker + "Finished checking files\n" + area.slice(0, -4));
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, area.slice(-4));
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_PATCH_CHECK_COMPLETE, context, expect.objectContaining({ pid: client.pid }),
  );
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP, context, expect.anything(),
  );
});

it("stops on a POE1 GGG area line without a numeric client ID", async () => {
  const log = path.join(dir, "logs/Client.txt");
  await beginReportRun(dir, "POE1", "GGG");
  await watcher.startMonitoring("GGG", "POE1", 99);
  await fs.writeFile(log, '***** LOG FILE OPENING *****\n[DEBUG Client] Generating level 71 area "MapWorldsArmoury" with seed 12345\n');
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP, context, expect.anything(),
  );
});

it("does not stop on chat, quoted area logs, or incomplete area descriptions", async () => {
  await start();
  await fs.writeFile(file, marker +
    "[INFO Client 1234] @From Player: " + area +
    "[INFO Client 1234] SomePlayer: " + area +
    "[DEBUG Client 1234] Example: " + area +
    area.slice(area.indexOf("Generating")) +
    '[DEBUG Client 1234] Generating level 47 area "G4_3_1" with seed \n');
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, started);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP, context, expect.objectContaining({ startupTime: 4.5 }),
  );
});

it("prioritizes an actual startup appearing later in the same batch", async () => {
  await start();
  await fs.writeFile(file, marker + area + started);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP, context, expect.objectContaining({ startupTime: 4.5 }),
  );
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["[STARTUP] Game in ", "4.5 seconds\n", true],
  ["[DEBUG Client 1234] Other ", "game activity\n", false],
] as const)("waits for a split record after area generation (%s)", async (part, rest, startup) => {
  await start();
  await fs.writeFile(file, marker + area + part);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, rest);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
  const startups = vi.mocked(eventBus.emit).mock.calls.filter(([type]) =>
    type === EventType.LOG_GAME_STARTUP);
  expect(startups).toHaveLength(startup ? 1 : 0);
});

it.each(["Web root: https://primary/patch/", "Finished checking files", "Transferred a partial file"])(
  "keeps the timer on patch activity after an area (%s)",
  async (patch) => {
    await start();
    await fs.writeFile(file, marker + area + patch + "\n");
    await watcher["checkLog"]();
    expect(vi.getTimerCount()).toBe(1);
    await fs.appendFile(file, started);
    await watcher["checkLog"]();
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.LOG_GAME_STARTUP, context, expect.objectContaining({ startupTime: 4.5 }),
    );
  },
);

it("keeps watching when the next patch session follows an area during a PID handoff", async () => {
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await fs.writeFile(file, marker + area + marker + "Finished checking files\n");
  await eventBus.emit(EventType.PROCESS_START, context, { ...client, pid: 92 });
  await watcher.finishClient(client.pid);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await fs.appendFile(file, "Transferred a partial file\n".repeat(10));
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED, context, expect.objectContaining({ pid: 92 }),
  );
});

it.each(["PID", "rotation", "marker"])("forgets a pending area after %s changes", async (change) => {
  await start();
  await fs.writeFile(file, marker + area + "partial ");
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  if (change === "PID") {
    await eventBus.emit(EventType.PROCESS_START, context, { ...client, pid: 92 });
    await watcher.finishClient(client.pid);
  } else if (change === "rotation") {
    await fs.rename(file, file + ".older");
  } else {
    await fs.appendFile(file, "\n" + marker);
  }
  await fs.appendFile(file, "new log\n");
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
});

it("accepts a late log and truncated lines, flushing the last error on exit", async () => {
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await watcher["checkLog"]();
  await fs.writeFile(file, marker + "Web root: https://primary/");
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_WEB_ROOT_FOUND,
    context,
    expect.anything(),
  );
  await fs.appendFile(
    file,
    "patch/\n" + Array(10).fill("Transferred a partial file").join("\n"),
  );
  await watcher.finishClient(client.pid);
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_WEB_ROOT_FOUND,
    context,
    expect.objectContaining({ webRoot: "https://primary/patch/" }),
  );
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED,
    context,
    expect.objectContaining({ pid: client.pid, errorCount: 10 }),
  );
  expect(vi.getTimerCount()).toBe(0);
});
it("does not replay a consumed startup on a replacement PID before its log opens", async () => {
  await fs.writeFile(file, "");
  await beginReportRun(dir, "POE2", "Kakao");
  await fs.appendFile(file, marker + started);
  await start();
  await watcher["checkLog"]();
  await watcher.finishClient(client.pid);
  const replacement = { ...client, pid: 92 };
  await eventBus.emit(EventType.PROCESS_START, context, replacement);
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.objectContaining({ pid: replacement.pid }),
  );
  await fs.appendFile(file, marker + "Transferred a partial file\n".repeat(10));
  await watcher.finishClient(replacement.pid);
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED,
    context,
    expect.objectContaining({ pid: replacement.pid, errorCount: 10 }),
  );
});
it.each(["before", "during", "after"])(
  "tracks startup in an in-place rewrite %s opening the patch log",
  async (when) => {
    const old = "previous session\n".repeat(15);
    await fs.writeFile(file, old);
    await beginReportRun(dir, "POE2", "Kakao");
    const current = marker + started + "other text\n".repeat(60);
    if (when === "before") await fs.writeFile(file, current);
    await start();
    if (when === "after") {
      await fs.appendFile(file, marker + "Transferred a partial file\n".repeat(9));
      await watcher["checkLog"]();
    }
    if (when !== "before") await fs.writeFile(file, current);
    await watcher["checkLog"]();
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.LOG_GAME_STARTUP, context, expect.objectContaining({pid: client.pid}),
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("does not replay a completed game when only the log timestamp changed", async () => {
  await fs.writeFile(file, marker + started);
  await beginReportRun(dir, "POE2", "Kakao");
  await fs.utimes(file, new Date(), new Date(Date.now() + 2000));
  await start();
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP, context, expect.anything(),
  );
  expect(vi.getTimerCount()).toBe(1);
});
it("detects a same-size log replacement before the first check", async () => {
  const replacement = marker + started;
  await fs.writeFile(file, "x".repeat(Buffer.byteLength(replacement)));
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await fs.rename(file, file + ".old");
  await fs.writeFile(file, replacement);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.objectContaining({ pid: client.pid }),
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("does not mix an incomplete patch line or old errors into a rotated log", async () => {
  await fs.writeFile(file, "");
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  const old =
    marker +
    "Transferred a partial file\n".repeat(9) +
    "Web root: https://old/";
  await fs.appendFile(file, old);
  await watcher["checkLog"]();
  await fs.rename(file, file + ".old");
  await fs.writeFile(
    file,
    marker + " ".repeat(old.length) + "\nTransferred a partial file\n",
  );
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED,
    context,
    expect.anything(),
  );
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_WEB_ROOT_FOUND,
    context,
    expect.anything(),
  );
});

it("honors the latest session when a single read covers two launches", async () => {
  await fs.writeFile(file, "");
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await fs.appendFile(
    file,
    marker + started + marker + "Transferred a partial file\n".repeat(10),
  );
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.anything(),
  );
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED,
    context,
    expect.objectContaining({ errorCount: 10 }),
  );
});

it.each(["before", "after"])(
  "ignores chat quoting session and startup markers %s opening the log",
  async (when) => {
    await fs.writeFile(file, "");
    const log = marker + started + "[INFO Client 91] #Player: " + marker;
    if (when === "before") await fs.appendFile(file, log);
    await start();
    if (when === "after") await fs.appendFile(file, log);
    await watcher["checkLog"]();
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.LOG_GAME_STARTUP,
      context,
      expect.objectContaining({ pid: client.pid, startupTime: 4.5 }),
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["split", "clipped", "initial"])("discards a %s chat prefix without losing the next patch event", async mode => {
  await fs.writeFile(file, "");
  await beginReportRun(dir, "POE2", "Kakao");
  if (mode !== "initial") await start();
  await fs.appendFile(file, "[INFO Client 91] #Player: " + "x".repeat(mode === "split" ? 9000 : 2 * 1024 * 1024));
  if (mode === "split") await watcher["checkLog"]();
  await fs.appendFile(file, "Web root: https://quoted/\nWeb root: https://real/\n" + started);
  if (mode === "initial") await start();
  await watcher["checkLog"]();
  expect(eventBus.emit).not.toHaveBeenCalledWith(EventType.LOG_WEB_ROOT_FOUND, context,
    expect.objectContaining({ webRoot: "https://quoted/" }));
  expect(eventBus.emit).toHaveBeenCalledWith(EventType.LOG_WEB_ROOT_FOUND, context,
    expect.objectContaining({ webRoot: "https://real/" }));
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores quoted patch events until a real startup ends monitoring", async () => {
  const chat = "[INFO Client 91] @From Player: ";
  await fs.writeFile(file, marker);
  await start();
  await fs.appendFile(
    file,
    chat +
      "Web root: https://quoted/\n" +
      chat +
      "Backup Web root: https://quoted/\n" +
      chat +
      "Finished checking files\n" +
      (chat + "Transferred a partial file\n").repeat(10) +
      chat +
      started,
  );
  await watcher["checkLog"]();
  for (const type of [
    EventType.LOG_WEB_ROOT_FOUND,
    EventType.LOG_BACKUP_WEB_ROOT_FOUND,
    EventType.LOG_PATCH_CHECK_COMPLETE,
    EventType.LOG_GAME_STARTUP,
    EventType.LOG_ERROR_DETECTED,
  ]) {
    expect(eventBus.emit).not.toHaveBeenCalledWith(
      type,
      context,
      expect.anything(),
    );
  }
  await fs.appendFile(file, started);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([0, 3600000, -3600000])("bounds the missing log wait despite a clock correction of %i ms", async (jump) => {
  await start();
  vi.setSystemTime(Date.now() + jump);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(31000);
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
});
it("never falls back to a different game's PID after its startup stopped monitoring", async () => {
  await fs.writeFile(file, marker + started);
  await start();
  await watcher["checkLog"]();
  expect(vi.getTimerCount()).toBe(0);
  const next = { ...client, gameId: "POE1", pid: 92 };
  await beginReportRun(dir, "POE1", "Kakao");
  await eventBus.emit(EventType.PROCESS_START, context, next);
  await fs.appendFile(
    file,
    marker + Array(10).fill("Transferred a partial file").join("\n"),
  );
  await watcher.finishClient(next.pid);
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_ERROR_DETECTED,
    context,
    expect.objectContaining({
      pid: next.pid,
      gameId: next.gameId,
      errorCount: 10,
    }),
  );
  expect(vi.getTimerCount()).toBe(0);
});
it("cannot re-arm an old patch timer if the service stops during a PID handoff", async () => {
  await fs.writeFile(file, "");
  await start();
  const handoff = eventBus.emit(EventType.PROCESS_START, context, {
    ...client,
    pid: 92,
  });
  await watcher.stop();
  await handoff;
  expect(vi.getTimerCount()).toBe(0);
  expect(watcher["isMonitoring"]).toBe(false);
});
it("keeps the active client when an overlapping process ends and unsubscribes on stop", async () => {
  await fs.writeFile(file, "");
  await start();
  await eventBus.emit(EventType.PROCESS_START, context, { ...client, pid: 92 });
  await watcher.finishClient(92);
  await fs.appendFile(file, marker + started);
  await watcher["checkLog"]();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.LOG_GAME_STARTUP,
    context,
    expect.objectContaining({ pid: client.pid }),
  );
  await watcher.stop();
  await start();
  expect(vi.getTimerCount()).toBe(0);
});

it("attributes a new session already written before PID handoff to the replacement and stops the timer", async () => {
  await fs.writeFile(file, "");
  await beginReportRun(dir, "POE2", "Kakao");
  await start();
  await fs.appendFile(file, marker + "Finished checking files\n");
  await watcher["checkLog"]();
  // ProcessWatcher announces new clients before retiring missing PIDs.
  await fs.appendFile(file, marker + started);
  await eventBus.emit(EventType.PROCESS_START, context, { ...client, pid: 92 });
  await watcher.finishClient(client.pid);
  await watcher["checkLog"]();
  const startups = vi.mocked(eventBus.emit).mock.calls.filter(([type]) =>
    type === EventType.LOG_GAME_STARTUP);
  expect(startups).toEqual([[EventType.LOG_GAME_STARTUP, context, expect.objectContaining({pid: 92})]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not join an old patcher's partial URL or errors to a replacement's log", async () => {
  await fs.writeFile(file, marker);
  await start();
  await fs.appendFile(file, "Transferred a partial file\n".repeat(9) + "Web root: https://old/");
  await watcher["checkLog"]();
  await eventBus.emit(EventType.PROCESS_START, context, { ...client, pid: 92 });
  await watcher.finishClient(client.pid);
  await fs.appendFile(file, "patch/\nTransferred a partial file\n");
  await watcher["checkLog"]();
  for (const type of [EventType.LOG_WEB_ROOT_FOUND, EventType.LOG_ERROR_DETECTED])
    expect(eventBus.emit).not.toHaveBeenCalledWith(type, context, expect.anything());
});
