// @vitest-environment node
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import { ThemeCacheManager } from "../services/ThemeCacheManager";

const mock = vi.hoisted(() => ({
  root: "",
  read: vi.fn(),
  save: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("electron", () => ({ app: { getPath: () => mock.root } }));
vi.mock("../store", () => ({ getConfig: mock.read }));
vi.mock("../utils/config-utils", () => ({ setConfigWithEvent: mock.save }));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
    error() {}
    warn() {}
    silent() {
      return this;
    }
  },
}));

const theme = {
  id: "season-1",
  name: "Season 1",
  assets: { background: "assets/bg.webp", logo: "assets/logo.webp" },
};
const data = { poe1: [], poe2: [theme] };
let manager: ThemeCacheManager;
let manifest: string;
beforeEach(async () => {
  mock.root = await mkdtemp(path.join(os.tmpdir(), "poe-theme-"));
  manager = new ThemeCacheManager();
  await mkdir(manager.getThemeDir(), { recursive: true });
  manifest = path.join(manager.getThemeDir(), "themes.json");
  mock.fetch.mockReset();
  mock.save.mockReset();
  mock.read.mockReset().mockReturnValue(DEFAULT_CONFIG.remoteThemeSettings);
  vi.stubGlobal("fetch", mock.fetch);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(mock.root, { recursive: true, force: true });
});

it("initializes both games from disk without waiting for any network request", async () => {
  await writeFile(manifest, JSON.stringify(data));
  mock.fetch.mockRejectedValue(new Error("offline"));
  await manager.init();
  expect(await manager.getThemes()).toEqual(data);
  expect(mock.fetch).not.toHaveBeenCalled();
});
it("rebuilds a missing cache without sending its old modification date", async () => {
  mock.read.mockReturnValue({
    ...DEFAULT_CONFIG.remoteThemeSettings,
    lastModified: "yesterday",
    lastSync: Date.now(),
  });
  mock.fetch.mockResolvedValueOnce(Response.json(data));
  await manager.init();
  await expect(manager.syncThemes()).resolves.toBe(true);
  expect(mock.fetch.mock.calls[0][1].headers).not.toHaveProperty(
    "If-Modified-Since",
  );
  expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(data);
  expect(mock.save.mock.calls.at(-1)?.[1].lastModified).toBeUndefined();
});
it("shares one refresh and preserves settings changed while the request is pending", async () => {
  let finish!: (r: Response) => void;
  mock.fetch.mockReturnValue(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  const first = manager.syncThemes();
  const second = manager.syncThemes();
  const selectedThemes = { POE1: "auto", POE2: theme.id };
  mock.read.mockReturnValue({ autoApply: false, selectedThemes });
  finish(Response.json(data));
  await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  expect(mock.fetch).toHaveBeenCalledOnce();
  expect(mock.save).toHaveBeenCalledWith(
    "remoteThemeSettings",
    expect.objectContaining({ autoApply: false, selectedThemes }),
  );
});
it("keeps the usable local list after a malformed response, even after restart", async () => {
  await writeFile(manifest, JSON.stringify(data));
  mock.read.mockReturnValue({
    ...DEFAULT_CONFIG.remoteThemeSettings,
    lastSync: Date.now(),
  });
  await manager.init();
  mock.fetch.mockResolvedValueOnce(Response.json({ poe1: [], poe2: [null] }));
  await expect(manager.syncThemes(true)).rejects.toThrow();
  expect(await manager.getThemes()).toEqual(data);
  expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(data);
  expect(mock.save).not.toHaveBeenCalled();
});
it("falls back for broken local data and recovers on the next refresh", async () => {
  await writeFile(manifest, '{"poe1":true,"poe2":{}}');
  mock.fetch.mockResolvedValueOnce(Response.json(data));
  await manager.init();
  await expect(manager.getActiveTheme("POE2")).resolves.toBeNull();
  await expect(manager.syncThemes()).resolves.toBe(true);
  expect(await manager.getThemes()).toEqual(data);
});
it("does not overwrite cached images with incomplete responses and can retry", async () => {
  const changed = { ...theme, assetsHashes: { logo: "90015098" } };
  await writeFile(manifest, JSON.stringify({ poe1: [], poe2: [changed] }));
  const folder = path.join(manager.getThemeDir(), "poe2", theme.id);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "logo.webp"), "old");
  await writeFile(path.join(folder, "bg.webp"), "old");
  mock.fetch
    .mockResolvedValueOnce(new Response("bad"))
    .mockResolvedValueOnce(new Response("abc"));
  await manager.init();
  const logo = path.join(folder, "logo.webp");
  await manager.getActiveTheme("POE2");
  expect(await readFile(logo, "utf8")).toBe("old");
  const views = await Promise.all([
    manager.getActiveTheme("POE2"),
    manager.getActiveTheme("POE2"),
  ]);
  expect(views.map((v) => v?.id)).toEqual([theme.id, theme.id]);
  expect(mock.fetch).toHaveBeenCalledTimes(2);
  expect(await readFile(logo, "utf8")).toBe("abc");
});
