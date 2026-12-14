// @vitest-environment node
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { PatchManager } from "../services/PatchManager";
const request = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: request }));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
    error() {}
  },
}));
vi.mock("../utils/RemoteVersionResolver", () => ({
  RemoteVersionResolver: {},
}));
let dir: string;
let manager: PatchManager;
const data = (length = 3) => ({
  headers: { "content-length": String(length) },
  data: Readable.from([Buffer.from("new")]),
});
const run = (files = ["game.exe"], fallback?: string) =>
  manager["processDownloads"](dir, "https://primary/", files, fallback);
beforeEach(async () => {
  request.mockReset();
  manager = new PatchManager({ getConfig: () => true } as never);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-recovery-"));
  await fs.writeFile(path.join(dir, "game.exe"), "old");
  await fs.mkdir(path.join(dir, ".patch_backups"));
  await fs.writeFile(path.join(dir, ".patch_backups/old.exe"), "backup");
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});
it("keeps all originals and prior backup on a short parallel download", async () => {
  request.mockResolvedValueOnce(data()).mockResolvedValueOnce(data(10));
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("크기");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
  ).toBe("backup");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it("backs up and replaces even via fallback", async () => {
  request
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(data());
  await run(undefined, "https://backup/");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("new");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/game.exe"), "utf8"),
  ).toBe("old");
});
it("does not retry disk errors as network failures", async () => {
  request.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOSPC" }));
  await expect(run(undefined, "https://backup/")).rejects.toThrow("ENOSPC");
  expect(request).toHaveBeenCalledTimes(1);
});
it("rejects escaping filenames before writes", async () => {
  await expect(run(["../game.exe"])).rejects.toThrow("경로");
  expect(request).not.toHaveBeenCalled();
});
