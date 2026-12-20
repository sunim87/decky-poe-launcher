// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applyPoe1QuietSound } from "../utils/poe-sound-config";

let root: string;
let ini: string;
let backup: string;
const original =
  "\uFEFF[DISPLAY]\r\ndevice_type=DirectX12\r\nmaster_volume2=65\r\n" +
  "[SOUND]\r\nmaster_volume2=0\r\nitem_filter_sound_volume2=60\r\nmusic_volume2=37\r\n";
vi.mock("electron", () => ({ app: { getPath: () => root } }));
vi.mock("../utils/logger", () => ({
  logger: { log: vi.fn(), error: vi.fn() },
}));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "poe-sound-"));
  const dir = path.join(root, "My Games", "Path of Exile");
  await fs.mkdir(dir, { recursive: true });
  ini = path.join(dir, "production_Config.ini");
  backup = path.join(dir, "launcher-quiet-sound-backup.json");
  await fs.writeFile(ini, original);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it("reads volumes only in SOUND, leaves DISPLAY alone, and restores absent keys", async () => {
  await applyPoe1QuietSound(true);
  const on = await fs.readFile(ini, "utf8");
  expect(on).toContain(
    "\uFEFF[DISPLAY]\r\ndevice_type=DirectX12\r\nmaster_volume2=65\r\n",
  );
  expect(on.split("[SOUND]")[1]).toContain("master_volume2=100");
  expect(on).toContain("item_filter_sound_volume2=60");
  expect(on).toContain("music_volume2=false");
  const old = new Date(2000, 0, 1);
  await fs.utimes(ini, old, old);
  await applyPoe1QuietSound(true);
  expect((await fs.stat(ini)).mtimeMs).toBe(old.getTime());
  await applyPoe1QuietSound(false);
  expect(await fs.readFile(ini, "utf8")).toBe(original);
  expect(await fs.readdir(path.dirname(ini))).toEqual([path.basename(ini)]);
});

it.each([true, false])(
  "rolls back sound and its backup when saving %s fails",
  async (enabled) => {
    if (!enabled) await applyPoe1QuietSound(true);
    const previous = await fs.readFile(ini);
    const saved = await fs.readFile(backup).catch(() => null);
    const fail = vi.fn(() => {
      throw new Error("save failed");
    });
    await expect(applyPoe1QuietSound(enabled, fail)).rejects.toThrow(
      "save failed",
    );
    expect(fail).toHaveBeenCalledOnce();
    expect(await fs.readFile(ini)).toEqual(previous);
    expect(await fs.readFile(backup).catch(() => null)).toEqual(saved);
    await applyPoe1QuietSound(enabled);
    expect(
      (await fs.readFile(ini, "utf8")).includes("music_volume2=false"),
    ).toBe(enabled);
  },
);

it.each(["{", "null", "{}", '{"music_volume2":"50\\n[BAD]"}'])(
  "never silently discards a damaged sound backup (%s)",
  async (damaged) => {
    await applyPoe1QuietSound(true);
    const before = await fs.readFile(ini);
    await fs.writeFile(backup, damaged);
    await expect(applyPoe1QuietSound(false)).rejects.toThrow("백업");
    expect(await fs.readFile(backup, "utf8")).toBe(damaged);
    expect(await fs.readFile(ini)).toEqual(before);
  },
);

it("does not save the toggle when the original settings cannot be read", async () => {
  await fs.unlink(ini);
  await fs.mkdir(ini);
  const save = vi.fn();
  await expect(applyPoe1QuietSound(true, save)).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
  expect((await fs.stat(ini)).isDirectory()).toBe(true);
});
