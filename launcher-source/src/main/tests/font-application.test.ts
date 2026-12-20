// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { FontIpcHandler } from "../events/handlers/FontIpcHandler";
import { FontManager } from "../services/FontManager";

const mocks = vi.hoisted(() => ({
  handle: vi.fn(), wine: vi.fn(), directory: "", save: vi.fn(),
  config: { appliedFonts: { GGG: "previous" } },
  install: vi.fn(), remove: vi.fn(), download: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => mocks.directory, getAppPath: () => mocks.directory },
  ipcMain: { handle: mocks.handle }, BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: mocks.wine }));
vi.mock("../utils/process", () => ({ getProcessesInfo: async () => [] }));
vi.mock("../utils/logger", () => ({ Logger: class {
  info() {} log() {} warn() {} error() {}
} }));
vi.mock("../store", () => ({
  getConfig: (key: keyof typeof mocks.config) => mocks.config[key],
}));
vi.mock("../utils/config-utils", () => ({ setConfigWithEvent: mocks.save }));
vi.mock("../utils/powershell", () => ({ PowerShellManager: { getInstance: () => ({
  installSystemFont: mocks.install, removeSystemFont: mocks.remove,
}) } }));

function manager() {
  return Object.assign(Object.create(FontManager.prototype), {
    initPromise: Promise.resolve(),
    customFontsDir: mocks.directory,
    fontsMap: new Map([["local", { id: "local", fileName: "local.ttf" }]]),
    remoteCatalog: [{ id: "previous", fullNames: { en: "Old" } }],
    syncEngine: { downloadFont: mocks.download },
    mutateFontName: async () => Buffer.from("local font fixture"),
  }) as FontManager;
}

beforeEach(async () => {
  mocks.directory = await fs.mkdtemp(path.join(os.tmpdir(), "poe-font-"));
  mocks.wine.mockReturnValue(false);
  mocks.config.appliedFonts = { GGG: "previous" };
  mocks.save.mockClear();
  mocks.install.mockReset().mockResolvedValue(true);
  mocks.remove.mockReset().mockResolvedValue(true);
  mocks.download.mockReset().mockResolvedValue(false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mocks.directory, { recursive: true, force: true });
});

it("skips Windows migration and remote catalog startup entirely under Proton", async () => {
  FontIpcHandler.register();
  const check = mocks.handle.mock.calls.find(([id]) => id === "font:check-migration")![1];
  const fm = manager();
  vi.spyOn(fm, "checkFontMigration").mockResolvedValue({ prompt: true });
  const get = vi.spyOn(FontManager, "getInstance").mockReturnValue(fm);
  mocks.wine.mockReturnValue(true);
  expect(await check()).toEqual({ prompt: false });
  expect(get).not.toHaveBeenCalled();
  mocks.wine.mockReturnValue(false);
  expect(await check()).toEqual({ prompt: true });
});

it("never marks a failed remote reinstallation as migrated", async () => {
  await expect(manager().completeFontMigration()).rejects.toThrow(/다운로드/);
  expect(mocks.save).not.toHaveBeenCalled();
});

it("keeps the selected font when restoring system defaults fails", async () => {
  mocks.remove.mockResolvedValue(false);
  await expect(manager().applyBatch({ GGG: "DEFAULT" })).rejects.toThrow();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.config.appliedFonts.GGG).toBe("previous");
});

it.each(["reject", "false"])("cleans the temporary font after an installation failure (%s)", async (failure) => {
  if (failure === "reject") mocks.install.mockRejectedValueOnce(new Error("write failed"));
  else mocks.install.mockResolvedValueOnce(false);
  await expect(manager().applyBatch({ GGG: "local" })).rejects.toThrow();
  expect(mocks.install).toHaveBeenCalledOnce();
  expect(await fs.readdir(mocks.directory)).toEqual([]);
  expect(mocks.save).not.toHaveBeenCalled();
});

it("records the assignment only after both fonts are installed", async () => {
  await manager().applyBatch({ GGG: "local" });
  expect(mocks.install).toHaveBeenCalledTimes(2);
  expect(mocks.save).toHaveBeenCalledWith("appliedFonts", { GGG: "local" });
  expect(await fs.readdir(mocks.directory)).toEqual([]);
});
