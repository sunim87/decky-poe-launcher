// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { beforeEach, afterEach, it, expect, vi } from "vitest";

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
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});
const failingRename = (shouldFail: (from: string, to: string) => boolean) => {
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (shouldFail(String(from), String(to))) {
      throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
};
it.each([true, false])(
  "rolls back file changes on a locked destination (backups=%s)",
  async (backup) => {
    manager = new PatchManager({ getConfig: () => backup } as never);
    const second = path.join(dir, "second.dll");
    await fs.writeFile(second, "previous");
    request.mockImplementation(async () => data());
    failingRename((_from, to) => to === second);
    await expect(run(["game.exe", "new.dll", "second.dll"])).rejects.toThrow(
      "EBUSY",
    );
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect(await fs.readFile(second, "utf8")).toBe("previous");
    expect(
      await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
    ).toBe("backup");
    expect((await fs.readdir(dir)).sort()).toEqual([
      ".patch_backups",
      "game.exe",
      "second.dll",
    ]);
  },
);
it("honors cancellation during the final rename and restores old files", async () => {
  manager["isPatching"] = true;
  request.mockImplementation(async () => data());
  failingRename((_from, to) => {
    if (to === path.join(dir, "second.dll")) manager.cancelPatch();
    return false;
  });
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("취소");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it("restores both the prior backup and originals on backup publication failure", async () => {
  request.mockResolvedValueOnce(data());
  failingRename(
    (from, to) =>
      path.basename(from) === "saved" &&
      to === path.join(dir, ".patch_backups"),
  );
  await expect(run()).rejects.toThrow("EBUSY");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
  ).toBe("backup");
});
it("keeps a recoverable copy if a previously replaced file also becomes locked", async () => {
  request.mockImplementation(async () => data());
  failingRename(
    (from, to) =>
      to === path.join(dir, "second.dll") ||
      (to === path.join(dir, "game.exe") &&
        path.basename(path.dirname(from)) === "saved"),
  );
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("복구 폴더");
  const stage = (await fs.readdir(dir)).find((file) =>
    file.startsWith(".patch_temp-"),
  )!;
  expect(
    await fs.readFile(path.join(dir, stage, "saved/game.exe"), "utf8"),
  ).toBe("old");
});
it("never reports a partial manual backup restore as success", async () => {
  await fs.writeFile(path.join(dir, ".patch_backups/game.exe"), "restore");
  let count = 0;
  failingRename(
    (from) => path.basename(path.dirname(from)) === "new" && ++count === 2,
  );
  expect(await manager.restoreLocalBackup(dir)).toBe(false);
  expect(count).toBe(2);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it("restores all staged backup files and retains the source", async () => {
  await fs.writeFile(path.join(dir, ".patch_backups/game.exe"), "restore");
  expect(await manager.restoreLocalBackup(dir)).toBe(true);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("restore");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/game.exe"), "utf8"),
  ).toBe("restore");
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
