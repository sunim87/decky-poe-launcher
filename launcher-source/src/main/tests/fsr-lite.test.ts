// @vitest-environment node
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { commandFile } from "./proc-command-fixture";
import { backupChunks, FsrFiles } from "../game/fsr-files";
import {
  applyFsrLite,
  applyMakoRenderer,
  fsrLiteOverrides,
  fsrLiteSettings,
  isGraphicsChangePending,
  prepareFsrDisplayRestore,
  previewFsrDisplayRestore,
  withGraphicsSettingChange,
} from "../game/fsr-lite";
import { withPoe1Settings } from "../utils/poe1-settings";

import type * as FileSystem from "node:fs/promises";

const state = vi.hoisted(() => ({
  documents: "",
  running: false,
  command: "",
  failIni: false,
  procError: "",
  procGone: false,
}));
vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => state.documents },
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof FileSystem>();
  return {
    ...actual,
    readdir: (file: string, ...args: unknown[]) =>
      file === "Z:\\proc"
        ? Promise.resolve(state.running || state.command ? ["123"] : [])
        : Reflect.apply(actual.readdir, actual, [file, ...args]),
    access: (file: string, ...args: unknown[]) =>
      file === "Z:\\proc\\123"
        ? state.procGone
          ? Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }))
          : Promise.resolve()
        : Reflect.apply(actual.access, actual, [file, ...args]),
    open: (file: string, ...args: unknown[]) =>
      file === "Z:\\proc\\123\\cmdline"
        ? state.procError
          ? Promise.reject(Object.assign(new Error("synthetic"), { code: state.procError }))
          : Promise.resolve(commandFile(
            state.command || "C:\\Game\\PathOfExile_KG.exe\0secret-token", 7,
          ))
        : Reflect.apply(actual.open, actual, [file, ...args]),
    writeFile: (file: string, ...args: unknown[]) => {
      if (state.failIni && file.endsWith("production_Config.ini")) {
        state.failIni = false;
        // Simulate failure after truncation, not just a rejected open().
        return actual.writeFile(file, "").then(() => {
          throw Object.assign(new Error("simulated disk error"), {
            code: "ENOSPC",
          });
        });
      }
      return Reflect.apply(actual.writeFile, actual, [file, ...args]);
    },
  };
});

let temporary: string, game: string, ini: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), "poe-fsr-test-"));
  state.documents = path.join(temporary, "Documents");
  state.running = false;
  state.command = "";
  state.failIni = false;
  state.procError = "";
  state.procGone = false;
  Object.defineProperty(process, "resourcesPath", {
    value: temporary,
    configurable: true,
  });
  game = path.join(temporary, "Game");
  ini = path.join(
    state.documents,
    "My Games/Path of Exile 2/poe2_production_Config.ini",
  );
  const source = path.join(temporary, "assets/fsr-lite");
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(game);
  await fs.mkdir(path.dirname(ini), { recursive: true });
  const files = {
    "OptiScaler.dll": "proxy",
    "OptiScaler.ini": "[FSR]\nUpscalerIndex=auto\n",
    "amd_fidelityfx_dx12.dll": "loader",
    "amd_fidelityfx_framegeneration_dx12.dll": "fg",
    "amd_fidelityfx_upscaler_dx12.dll": "lite",
    "libxess.dll": "xess",
  };
  const hashes: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(source, name), content);
    hashes[name] = createHash("sha256").update(content).digest("hex");
  }
  await fs.writeFile(path.join(source, "hashes.json"), JSON.stringify(hashes));
  await fs.writeFile(
    ini,
    "[DISPLAY]\nupscale=FSR\nreflex_mode=On\ntexture_quality=High\nrenderer_type=Vulkan\n",
  );
  await fs.writeFile(path.join(game, "libxess.dll"), "original-xess");
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

describe("POE1 MAKO renderer", () => {
  const settingsPath = () =>
    path.join(state.documents, "My Games/Path of Exile/production_Config.ini");

  it("leaves a partial settings file intact and retries once it is repaired", async () => {
    const file = settingsPath();
    const partial = "[DISPLAY]\ndevice_type=Vulk\0\0";
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, partial);
    const save = vi.fn();
    await expect(applyMakoRenderer("POE1", save)).rejects.toThrow("설정 파일");
    expect(await fs.readFile(file, "utf8")).toBe(partial);
    expect(save).not.toHaveBeenCalled();
    await fs.writeFile(file, "[DISPLAY]\ndevice_type=Vulkan");
    await applyMakoRenderer("POE1", save);
    expect(await fs.readFile(file, "utf8")).toBe("[DISPLAY]\ndevice_type=DirectX12");
    expect(save).toHaveBeenCalledOnce();
  });

  it("changes only POE1 DISPLAY.device_type on toggle and when re-launching", async () => {
    const file = settingsPath();
    const other = await fs.readFile(ini, "utf8");
    const original =
      "\uFEFF[DISPLAY]\r\ndevice_type=Vulkan\r\nframerate_limit=30\r\n[SOUND]\r\ndevice_type=Vulkan\r\nmaster_volume2=82\r\n";
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, original);
    const save = vi.fn();
    await applyMakoRenderer("POE1", save);
    expect(save).toHaveBeenCalledOnce();
    expect(await fs.readFile(file, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
    state.failIni = true;
    await applyMakoRenderer("POE1");
    expect(state.failIni).toBe(true);
    state.failIni = false;
    await fs.writeFile(file, original);
    await applyMakoRenderer("POE1");
    expect(await fs.readFile(file, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
    expect(await fs.readFile(ini, "utf8")).toBe(other);
    expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
  });

  it("creates the POE1 renderer setting on first launch and keeps sound edits", async () => {
    const file = settingsPath();
    await applyMakoRenderer("POE1");
    expect(await fs.readFile(file, "utf8")).toBe(
      "[DISPLAY]\ndevice_type=DirectX12\n",
    );
    const sound = withPoe1Settings(async () => {
      await fs.writeFile(file, "[SOUND]\nmaster_volume2=92\n");
    });
    await Promise.all([sound, applyMakoRenderer("POE1")]);
    expect(await fs.readFile(file, "utf8")).toBe(
      "[SOUND]\nmaster_volume2=92\n[DISPLAY]\ndevice_type=DirectX12\n",
    );
  });

  it("does not commit a failed change or strand its lock", async () => {
    const file = settingsPath();
    const save = vi.fn();
    state.running = true;
    await expect(applyMakoRenderer("POE1", save)).rejects.toThrow("종료한 뒤");
    state.running = false;
    state.failIni = true;
    await expect(applyMakoRenderer("POE1", save)).rejects.toThrow("disk error");
    expect(save).not.toHaveBeenCalled();
    await expect(
      applyMakoRenderer("POE1", () => {
        throw Error("write failed");
      }),
    ).rejects.toThrow("write failed");
    await expect(fs.access(file)).rejects.toThrow();
    await applyMakoRenderer("POE1", save);
    expect(save).toHaveBeenCalledOnce();
    expect(isGraphicsChangePending()).toBe(false);
  });
});

describe("POE2 MAKO renderer", () => {
  it("rejects FSR writes while a MAKO renderer rollback is still possible", async () => {
    const original = await fs.readFile(ini, "utf8");
    const save = async () => {
      await expect(applyFsrLite(game, true)).rejects.toThrow("진행 중");
      throw new Error("preference write failed");
    };
    await expect(applyMakoRenderer("POE2", save)).rejects.toThrow(
      "preference write failed",
    );
    expect(await fs.readFile(ini, "utf8")).toBe(original);
    expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    await applyFsrLite(game, true);
  });

  it("ignores bare key names before the actual renderer setting", async () => {
    const original = "[DISPLAY]\nrenderer_type\nrenderer_type=Vulkan\n";
    await fs.writeFile(ini, original);
    await applyMakoRenderer("POE2");
    expect(await fs.readFile(ini, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
  });

  it("changes only the DISPLAY renderer on toggle, with no FSR installation", async () => {
    const original =
      "\uFEFF[DISPLAY]\r\nrenderer_type=Vulkan\r\nframerate_limit=30\r\nreflex_mode=On\r\nupscale=FSR\r\n[OTHER]\r\nrenderer_type=Vulkan\r\n";
    await fs.writeFile(ini, original);
    const save = vi.fn(() => {
      expect(isGraphicsChangePending()).toBe(true);
    });
    await applyMakoRenderer("POE2", save);
    expect(save).toHaveBeenCalledOnce();
    expect(await fs.readFile(ini, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
    expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    expect(isGraphicsChangePending()).toBe(false);
  });

  it("enforces DX12 again at launch without rewriting unchanged files", async () => {
    await applyFsrLite(game, false, "normal", false);
    const original = await fs.readFile(ini, "utf8");
    expect(original).toContain("renderer_type=Vulkan");
    await applyFsrLite(game, false, "normal", true);
    expect(await fs.readFile(ini, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
    state.failIni = true;
    await applyFsrLite(game, false, "normal", true);
    expect(state.failIni).toBe(true);
    state.failIni = false;
    await fs.writeFile(ini, original);
    await applyFsrLite(game, false, "normal", true);
    expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=DirectX12");
  });

  it("handles the first run before the settings directory exists", async () => {
    await fs.rm(path.dirname(ini), { recursive: true });
    await applyFsrLite(game, false, "normal", true);
    expect(await fs.readFile(ini, "utf8")).toBe(
      "[DISPLAY]\nrenderer_type=DirectX12\n",
    );
  });

  it.each([
    [
      "[DISPLAY]\n[OTHER]\na=1",
      "[DISPLAY]\nrenderer_type=DirectX12\n[OTHER]\na=1",
    ],
    ["[OTHER]\na=1", "[OTHER]\na=1\n[DISPLAY]\nrenderer_type=DirectX12\n"],
    ["[DISPLAY]\n", "[DISPLAY]\nrenderer_type=DirectX12\n"],
  ])("creates a missing renderer key in %s", async (original, expected) => {
    await fs.writeFile(ini, original);
    await applyMakoRenderer("POE2", vi.fn());
    expect(await fs.readFile(ini, "utf8")).toBe(expected);
  });

  it("keeps DX12 when disabling FSR under MAKO but restores the other game settings", async () => {
    const original = await fs.readFile(ini, "utf8");
    await applyFsrLite(game, true);
    await applyMakoRenderer("POE2", vi.fn());
    await applyFsrLite(game, false, "normal", true);
    expect(await fs.readFile(ini, "utf8")).toBe(
      original.replace("Vulkan", "DirectX12"),
    );
    await expect(fs.access(path.join(game, "dxgi.dll"))).rejects.toThrow();
  });

  it("guards a running client and rolls back failed writes and mode changes", async () => {
    const original = await fs.readFile(ini, "utf8");
    const save = vi.fn();
    state.running = true;
    await expect(applyMakoRenderer("POE2", save)).rejects.toThrow("종료한 뒤");
    state.running = false;
    state.failIni = true;
    await expect(applyMakoRenderer("POE2", save)).rejects.toThrow("disk error");
    expect(save).not.toHaveBeenCalled();
    expect(await fs.readFile(ini, "utf8")).toBe(original);
    await expect(
      applyMakoRenderer("POE2", () => {
        throw Error("save failed");
      }),
    ).rejects.toThrow("save failed");
    expect(await fs.readFile(ini, "utf8")).toBe(original);
    expect(isGraphicsChangePending()).toBe(false);
    expect(await fs.readdir(path.dirname(ini))).toEqual([path.basename(ini)]);
  });
});

describe("FSR Lite display settings on POE2 removal", () => {
  it.each(["launch", "repair", "toggle", "off"] as const)(
    "takes a fresh DISPLAY baseline when reusing a removed game directory (%s)", async mode => {
      const proxy = path.join(game, "dxgi.dll");
      await fs.writeFile(proxy, "player DLL");
      await applyFsrLite(game, true);
      const restore = await prepareFsrDisplayRestore(game, false, await previewFsrDisplayRestore(game));
      await restore!();
      const fresh = "[DISPLAY]\nupscale=NIS\nreflex_mode=Off\ntexture_quality=Low\nrenderer_type=DirectX12\n";
      await fs.writeFile(ini, fresh);
      if (mode === "repair") await fs.unlink(proxy);
      if (mode !== "off") {
        await applyFsrLite(game, true, "normal", false, mode === "toggle" ? "toggle" : "launch");
        await applyFsrLite(game, true);
        expect(await fs.readFile(ini, "utf8")).toContain("upscale=DLSS");
      }
      await applyFsrLite(game, false);
      expect(await fs.readFile(ini, "utf8")).toBe(fresh);
      expect(await fs.readFile(proxy, "utf8")).toBe("player DLL");
      expect(await fs.readdir(game)).not.toContain(".poe-fsr-lite-display-reset");
    },
  );

  it.each(["before", "after"] as const)("keeps Vulkan chosen %s removal through same-path reinstall", async when => {
    await fs.writeFile(ini, "[DISPLAY]\nrenderer_type=DirectX12\nupscale=NIS\nreflex_mode=On\n");
    await applyFsrLite(game, true);
    const fresh = "[DISPLAY]\nrenderer_type=Vulkan\nupscale=FSR\nreflex_mode=On\n";
    if (when === "before") await fs.writeFile(ini, fresh);
    const restore = await prepareFsrDisplayRestore(game, false);
    await restore!();
    if (when === "after") await fs.writeFile(ini, fresh);
    const save = () => { throw new Error("save failed"); };
    await expect(applyFsrLite(game, true, "normal", false, "toggle", save)).rejects.toThrow("save failed");
    expect(await fs.readFile(ini, "utf8")).toBe(fresh);
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(fresh);
  });

  it("rejects a same-size backup edit between preview and confirmation", async () => {
    await applyFsrLite(game, true);
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const preview = await previewFsrDisplayRestore(game);
    const before = await fs.readFile(ini, "utf8");
    const original = await fs.readFile(manifest, "utf8");
    const edit = original.replace('"upscale":"FSR"', '"upscale":"NIS"');
    expect(edit).not.toBe(original);
    await fs.writeFile(manifest, edit);
    await expect(prepareFsrDisplayRestore(game, false, preview)).rejects.toThrow("변경");
    expect(await fs.readFile(ini, "utf8")).toBe(before);
    expect(await fs.readFile(manifest, "utf8")).toBe(edit);
  });

  it("keeps unrelated files at the display marker path during removal and reinstall", async () => {
    await applyFsrLite(game, true);
    const before = await fs.readFile(ini, "utf8");
    const marker = path.join(game, ".poe-fsr-lite-display-reset");
    await fs.writeFile(marker, "player file");
    await expect(prepareFsrDisplayRestore(game, false)).rejects.toThrow("복원 정보");
    await expect(applyFsrLite(game, false)).rejects.toThrow("복원 정보");
    expect(await fs.readFile(marker, "utf8")).toBe("player file");
    expect(await fs.readFile(ini, "utf8")).toBe(before);
  });

  it("expires the old DISPLAY baseline even if the game INI vanished before removal", async () => {
    await applyFsrLite(game, true);
    await fs.unlink(ini);
    const restore = await prepareFsrDisplayRestore(game, false, await previewFsrDisplayRestore(game));
    await restore?.();
    await expect(fs.access(ini)).rejects.toThrow();
    const fresh = "[DISPLAY]\nupscale=DLSS\nreflex_mode=Off\nrenderer_type=DirectX12\n";
    await fs.writeFile(ini, fresh);
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(fresh);
  });

  it.each(["concurrent edit", "disabled elsewhere"])(
    "retires only the old local DISPLAY baseline after removal (%s)", async mode => {
      await applyFsrLite(game, true);
      const active = mode === "concurrent edit";
      const fresh = "[DISPLAY]\nupscale=DLSS\nreflex_mode=Off\ntexture_quality=Low\nrenderer_type=DirectX12\n";
      if (!active) await fs.writeFile(ini, fresh);
      const manifest = path.join(game, ".poe-fsr-lite.json");
      const previous = await fs.readFile(manifest, "utf8");
      const restore = await prepareFsrDisplayRestore(game, false, await previewFsrDisplayRestore(game), active);
      if (active) {
        await fs.writeFile(ini, fresh);
        await expect(restore!()).rejects.toThrow("변경");
      } else {
        await restore!();
      }
      expect(await fs.readFile(ini, "utf8")).toBe(fresh);
      expect(await fs.readFile(manifest, "utf8")).toBe(previous);
      await applyFsrLite(game, true);
      await applyFsrLite(game, false);
      expect(await fs.readFile(ini, "utf8")).toBe(fresh);
    },
  );

  it.each([".poe-fsr-lite.json", "dxgi.dll"])("does not mark a changed installation as detached (%s)", async file => {
    await applyFsrLite(game, true);
    const before = await fs.readFile(ini, "utf8");
    const restore = await prepareFsrDisplayRestore(game, false, await previewFsrDisplayRestore(game), false);
    await fs.appendFile(path.join(game, file), " ");
    await expect(restore!()).rejects.toThrow("변경");
    expect(await fs.readdir(game)).not.toContain(".poe-fsr-lite-display-reset");
    expect(await fs.readFile(ini, "utf8")).toBe(before);
  });

  it("defers restoration until removal succeeds and keeps each folder's own proxy backup", async () => {
    const before = await fs.readFile(ini, "utf8");
    const proxy = path.join(game, "dxgi.dll");
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const opti = path.join(game, "OptiScaler.ini");
    await fs.writeFile(proxy, "first user proxy");
    await applyFsrLite(game, true);
    await fs.appendFile(opti, "\n; edited by user\n");
    const read = () => Promise.all([proxy, manifest, opti].map(file => fs.readFile(file, "utf8")));
    const files = await read();
    const restore = await prepareFsrDisplayRestore(game, false);
    expect(await fs.readFile(ini, "utf8")).toContain("upscale=DLSS");
    expect(restore).toBeDefined();
    await restore!();
    expect(await read()).toEqual(files);
    expect(await fs.readFile(ini, "utf8")).toBe(before);

    const moved = path.join(temporary, "New Game");
    await fs.mkdir(moved);
    await fs.writeFile(path.join(moved, "dxgi.dll"), "second user proxy");
    await applyFsrLite(moved, true);
    await applyFsrLite(moved, false);
    expect(await fs.readFile(ini, "utf8")).toBe(before);
    expect(await fs.readFile(path.join(moved, "dxgi.dll"), "utf8")).toBe("second user proxy");
    expect(await read()).toEqual(files);
  });

  it("preserves MAKO and the player's edits to managed and unrelated fields", async () => {
    await applyFsrLite(game, true);
    const settings = "[DISPLAY]\nupscale=NIS\nreflex_mode=off\nrenderer_type=DirectX12\ntexture_quality=Low\n";
    await fs.writeFile(ini, settings);
    const restore = await prepareFsrDisplayRestore(game, true);
    await restore!();
    expect(await fs.readFile(ini, "utf8")).toBe(settings.replace("reflex_mode=off", "reflex_mode=On"));
  });

  it("does not create a missing game INI or apply an unrelated manifest", async () => {
    expect(await prepareFsrDisplayRestore(game, false)).toBeUndefined();
    await applyFsrLite(game, true);
    const proxy = path.join(game, "dxgi.dll");
    await fs.writeFile(proxy, "unrelated proxy");
    await expect(prepareFsrDisplayRestore(game, false)).rejects.toThrow("변경");
    expect(await fs.readFile(proxy, "utf8")).toBe("unrelated proxy");
    await fs.unlink(ini);
    expect(await prepareFsrDisplayRestore(game, false)).toBeUndefined();
    await expect(fs.access(ini)).rejects.toThrow();
  });

  it("checks ownership again when publishing the restored INI", async () => {
    await applyFsrLite(game, true);
    const current = await fs.readFile(ini, "utf8");
    const restore = await prepareFsrDisplayRestore(game, false);
    const replace = FsrFiles.prototype.replace;
    const change = vi.spyOn(FsrFiles.prototype, "replace").mockImplementationOnce(
      async function (this: FsrFiles, ...args) {
        await fs.writeFile(path.join(game, "dxgi.dll"), "new user proxy");
        return replace.apply(this, args);
      },
    );
    try {
      await expect(restore!()).rejects.toThrow("변경");
    } finally {
      change.mockRestore();
    }
    expect(await fs.readFile(ini, "utf8")).toBe(current);
    expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe("new user proxy");
    expect(await fs.readdir(path.dirname(ini))).toEqual([path.basename(ini)]);
  });

  it.each(["running", "manifest", "proxy", "settings", "documents", "disk"])(
    "does not overwrite graphics after a change during removal (%s)", async change => {
      await applyFsrLite(game, true);
      const restore = await prepareFsrDisplayRestore(game, false);
      expect(restore).toBeDefined();
      if (change === "running") state.running = true;
      if (change === "manifest") await fs.appendFile(path.join(game, ".poe-fsr-lite.json"), " ");
      if (change === "proxy") await fs.writeFile(path.join(game, "dxgi.dll"), "other");
      if (change === "settings") await fs.appendFile(ini, "framerate_limit=41\n");
      if (change === "documents") state.documents = path.join(temporary, "Other");
      if (change === "disk") state.failIni = true;
      const current = await fs.readFile(ini, "utf8");
      await expect(restore!()).rejects.toThrow();
      expect(await fs.readFile(ini, "utf8")).toBe(current);
      expect(isGraphicsChangePending()).toBe(false);
    },
  );
});

describe("FSR Lite installation ownership", () => {
  it("restores a multi-block binary proxy exactly and rejects internal padding", async () => {
    const file = path.join(game, "dxgi.dll");
    const bytes = Buffer.alloc(1024 * 1024 + 1, 0xa5);
    await fs.writeFile(file, bytes);
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    expect((await fs.readFile(file)).equals(bytes)).toBe(true);
    const padded = Buffer.alloc(49151).toString("base64");
    expect(() => Array.from(backupChunks(padded + "AAAA"))).toThrow("복원");
  });

  it("rejects a silently shortened settings write before replacing the original", async () => {
    const original = await fs.readFile(ini);
    const write = fs.writeFile;
    const spy = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, _data, options) => {
      await write(file, "short", options);
    });
    const files = new FsrFiles();
    try {
      await expect(files.replace(ini, "그래픽 설정")).rejects.toThrow("설정 파일 검증 실패");
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(ini)).toEqual(original);
    expect(await fs.readdir(path.dirname(ini))).toEqual([path.basename(ini)]);
    await files.replace(ini, "그래픽 설정");
    await files.commit();
    expect(await fs.readFile(ini, "utf8")).toBe("그래픽 설정");
  });

  it.each(["OptiScaler.dll", "dxgi.dll", "backup"])(
    "rejects a damaged staged %s and allows a clean retry", async target => {
      const original = await fs.readFile(ini);
      const copy = fs.copyFile;
      const spy = vi.spyOn(fs, "copyFile").mockImplementation(async (from, to, flags) => {
        await copy(from, to, flags);
        if (target === "backup" && String(from) === ini)
          await fs.truncate(to, 1);
        else if (String(to).endsWith("-" + target))
          await fs.writeFile(to, "wrong"); // Same length as the fixture DLL.
      });
      try {
        await expect(applyFsrLite(game, true)).rejects.toThrow("검증 실패");
      } finally {
        spy.mockRestore();
      }
      expect(await fs.readFile(ini)).toEqual(original);
      expect(await fs.readdir(game)).not.toContain("dxgi.dll");
      expect(await fs.readdir(path.dirname(ini))).toEqual([path.basename(ini)]);
      await applyFsrLite(game, true);
      expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe("proxy");
    },
  );
  it.each([
    "amd_fidelityfx_dx12.dll",
    "amd_fidelityfx_upscaler_dx12.dll",
    "amd_fidelityfx_framegeneration_dx12.dll",
    "libxess.dll",
  ])("rejects a package missing the configured library %s before changing files", async (name) => {
    const list = path.join(temporary, "assets/fsr-lite/hashes.json");
    const complete = await fs.readFile(list, "utf8");
    const hashes = JSON.parse(complete);
    delete hashes[name];
    await fs.writeFile(list, JSON.stringify(hashes));
    const save = vi.fn();
    const original = await fs.readFile(ini, "utf8");
    const enable = () => applyFsrLite(game, true, "normal", false, "toggle", save);
    await expect(enable()).rejects.toThrow("설치 파일 목록");
    expect(save).not.toHaveBeenCalled();
    expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    expect(await fs.readFile(ini, "utf8")).toBe(original);
    await fs.writeFile(list, complete);
    await enable();
    expect(save).toHaveBeenCalledOnce();
    const installed = await fs.readFile(path.join(game, "POE-FSR-Lite", name));
    expect(installed).toEqual(await fs.readFile(path.join(temporary, "assets/fsr-lite", name)));
  });
  it.each([true, false])(
    "protects a foreign proxy during recovery of a pre-checksum install (on=%s)",
    async (enabled) => {
      const manifest = path.join(game, ".poe-fsr-lite.json");
      const proxy = path.join(game, "dxgi.dll");
      await fs.writeFile(proxy, "original proxy");
      await applyFsrLite(game, true);
      const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
      delete saved.originalHashes;
      delete saved.owned;
      delete saved.packageId;
      saved.phase = "installing";
      await fs.writeFile(manifest, JSON.stringify(saved));
      await fs.writeFile(proxy, "different tool");
      const save = vi.fn();
      const toggle = () =>
        applyFsrLite(game, enabled, "normal", false, "toggle", save);
      await expect(toggle()).rejects.toThrow("다른 프로그램");
      expect(save).not.toHaveBeenCalled();
      expect(await fs.readFile(proxy, "utf8")).toBe("different tool");
      expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toEqual(saved);

      // Either the original or the installed DLL can still be present after interruption.
      await fs.writeFile(proxy, enabled ? "original proxy" : "proxy");
      await toggle();
      if (enabled) await applyFsrLite(game, false);
      expect(save).toHaveBeenCalledOnce();
      expect(await fs.readFile(proxy, "utf8")).toBe("original proxy");
    },
  );
  it.each(["FSR", "MAKO"])(
    "never rewrites invalid UTF-8 in unrelated game settings during %s setup",
    async (mode) => {
      const broken = Buffer.concat([
        await fs.readFile(ini),
        Buffer.from("[OTHER]\nfilter="),
        Buffer.from([0xed, 0x95]),
      ]);
      await fs.writeFile(ini, broken);
      const save = vi.fn();
      const apply = mode === "FSR"
        ? applyFsrLite(game, true, "normal", false, "toggle", save)
        : applyMakoRenderer("POE2", save);
      await expect(apply).rejects.toThrow("설정 파일");
      expect(save).not.toHaveBeenCalled();
      expect(await fs.readFile(ini)).toEqual(broken);
      expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    },
  );
  it.each([
    ["installing", false],
    ["disabling", false],
    ["enabled", false],
    ["enabled", true],
  ] as const)(
    "protects the last good INI with a corrupt backup (phase=%s, proxy missing=%s)",
    async (phase, missingProxy) => {
      const manifest = path.join(game, ".poe-fsr-lite.json");
      const opti = path.join(game, "OptiScaler.ini");
      await fs.writeFile(opti, "original settings");
      await applyFsrLite(game, true);
      const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
      saved.phase = phase;
      saved.originalFiles["OptiScaler.ini"] = "";
      await fs.writeFile(manifest, JSON.stringify(saved));
      await fs.writeFile(opti, "original settings");
      if (missingProxy) await fs.unlink(path.join(game, "dxgi.dll"));
      await expect(applyFsrLite(game, true)).rejects.toThrow("복원 정보");
      expect(await fs.readFile(opti, "utf8")).toBe("original settings");
      expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toEqual(saved);
    },
  );
  it.each([true, false])(
    "never overwrites an unrelated proxy when current ownership metadata is lost (on=%s)",
    async (enabled) => {
      const manifest = path.join(game, ".poe-fsr-lite.json");
      const proxy = path.join(game, "dxgi.dll");
      await applyFsrLite(game, true);
      const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
      delete saved.owned;
      await fs.writeFile(manifest, JSON.stringify(saved));
      await fs.writeFile(proxy, "replacement DLL");
      const save = vi.fn();
      await expect(
        applyFsrLite(game, enabled, "normal", false, "toggle", save),
      ).rejects.toThrow("복원 정보");
      expect(save).not.toHaveBeenCalled();
      expect(await fs.readFile(proxy, "utf8")).toBe("replacement DLL");
      expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toEqual(saved);
    },
  );
  it("rejects a NUL-padded renderer before recording an unrestorable backup", async () => {
    const broken = "[DISPLAY]\nrenderer_type=Vulk\0\0\n";
    await fs.writeFile(ini, broken);
    await expect(applyFsrLite(game, true)).rejects.toThrow("설정 파일");
    expect(await fs.readFile(ini, "utf8")).toBe(broken);
    expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
  });
  it.each(["FSR", "MAKO"])("keeps a later game edit when the %s preference fails to save", async mode => {
    const before = await fs.readFile(ini, "utf8");
    const user = "[DISPLAY]\nrenderer_type=Vulkan\nframerate_limit=39\n";
    const save = async () => {
      await fs.writeFile(ini, user);
      throw new Error("preference write failed");
    };
    const operation = mode === "FSR"
      ? applyFsrLite(game, true, "normal", false, "toggle", save)
      : applyMakoRenderer("POE2", save);
    await expect(operation).rejects.toThrow("최신 설정을 보존했습니다");
    expect(await fs.readFile(ini, "utf8")).toBe(user);
    const folder = path.dirname(ini);
    const backups = (await fs.readdir(folder)).filter(name => name.startsWith(path.basename(ini) + ".poe-old-"));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(folder, backups[0]), "utf8")).toBe(before);
    expect(await fs.readdir(game)).not.toContain("dxgi.dll");
    expect(isGraphicsChangePending()).toBe(false);
  });
  it("preserves newer display settings if they change during FSR payload installation", async () => {
    const user = "[DISPLAY]\nrenderer_type=Vulkan\nframerate_limit=41\n";
    const install = FsrFiles.prototype.installPayload;
    const change = vi.spyOn(FsrFiles.prototype, "installPayload").mockImplementationOnce(async function (this: FsrFiles, ...args) {
      await install.apply(this, args);
      await fs.writeFile(ini, user);
    });
    const save = vi.fn();
    try {
      await expect(applyFsrLite(game, true, "normal", false, "toggle", save)).rejects.toThrow("설정 파일");
    } finally {
      change.mockRestore();
    }
    expect(save).not.toHaveBeenCalled();
    expect(await fs.readFile(ini, "utf8")).toBe(user);
    expect(await fs.readdir(game)).not.toContain("dxgi.dll");
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(user);
  });
  it("round-trips complete DISPLAY values containing equals signs", async () => {
    const original =
      "[DISPLAY]\nrenderer_type=Vulkan ; fallback=DX11\nupscale=FSR ; custom=1\n";
    await fs.writeFile(ini, original);
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(original);
  });
  it.each(["FSR", "MAKO"])(
    "waits for a rejected %s preference write before releasing rollback files",
    async (mode) => {
      const original = await fs.readFile(ini, "utf8");
      const save = () => {
        const failed = Promise.reject(new Error("late save failure"));
        void failed.catch(() => {});
        return failed;
      };
      const operation =
        mode === "FSR"
          ? applyFsrLite(game, true, "normal", false, "toggle", save)
          : applyMakoRenderer("POE2", save);
      await expect(operation).rejects.toThrow("late save failure");
      expect(await fs.readFile(ini, "utf8")).toBe(original);
      await expect(
        fs.access(path.join(game, ".poe-fsr-lite.json")),
      ).rejects.toThrow();
      expect(isGraphicsChangePending()).toBe(false);
    },
  );
  it.each([
    "",
    "[Log]\nLogToFile=true\nLogLevel=2\nLogAsync=true\nLogAsyncThreads=1\n",
  ])(
    "repairs an empty or log-only live INI at launch without losing the original pre-FSR file (%s)",
    async (truncated) => {
      const opti = path.join(game, "OptiScaler.ini");
      await fs.writeFile(opti, "pre-FSR settings");
      await applyFsrLite(game, true);
      const expected = await fs.readFile(opti, "utf8");
      await fs.writeFile(opti, truncated);
      await applyFsrLite(game, true, "debug");
      expect(await fs.readFile(opti, "utf8")).toBe(
        expected.replace("LogLevel=2", "LogLevel=1"),
      );
      await applyFsrLite(game, true);
      expect(await fs.readFile(opti, "utf8")).toBe(expected);
      await applyFsrLite(game, false);
      expect(await fs.readFile(opti, "utf8")).toBe("pre-FSR settings");
    },
  );
  it.each([false, true])(
    "fills missing FSR keys in a partial INI while keeping user edits (repair proxy=%s)",
    async (repairProxy) => {
      const file = path.join(game, "OptiScaler.ini");
      const dll = path.join(game, "dxgi.dll");
      await fs.writeFile(file, "pre-FSR");
      await applyFsrLite(game, true);
      if (repairProxy) await fs.unlink(dll);
      await fs.writeFile(file, [
        "[Upscalers]", "Dx12Upscaler=fsr31", "[Fsr]", "Fsr4ForceEnableInt8= ",
        "Fsr4EnableWatermark=true", "[User]", "Keep=1", "",
      ].join("\r\n"));
      await applyFsrLite(game, true, "debug");
      const debug = await fs.readFile(file, "utf8");
      expect(debug).toContain("Fsr4Update=true");
      expect(debug).toMatch(/Fsr4ForceEnableInt8= *3\r\n/);
      expect(debug).toContain("FfxDx12SRPath=.\\POE-FSR-Lite\\amd_fidelityfx_upscaler_dx12.dll");
      expect(debug).toContain("Fsr4EnableWatermark=true");
      expect(debug).toContain("[User]\r\nKeep=1");
      expect(debug).toContain("LogLevel=1");
      expect(debug.match(/Fsr4ForceEnableInt8=/g)).toHaveLength(1);
      expect(debug.match(/\[fsr\]/gi)).toHaveLength(1);
      await applyFsrLite(game, true);
      expect(await fs.readFile(file, "utf8")).toBe(debug.replace("LogLevel=1", "LogLevel=2"));
      await applyFsrLite(game, false);
      expect(await fs.readFile(file, "utf8")).toBe("pre-FSR");
    },
  );
  it.each([true, false])(
    "recovers a proxy upgrade interrupted before metadata commit (resume ON=%s)",
    async (resume) => {
      const proxy = path.join(game, "dxgi.dll");
      const opti = path.join(game, "OptiScaler.ini");
      const original = await fs.readFile(ini, "utf8");
      await fs.writeFile(proxy, "original user DLL");
      await fs.writeFile(opti, "original user INI");
      await applyFsrLite(game, true);
      const source = path.join(temporary, "assets/fsr-lite");
      const list = path.join(source, "hashes.json");
      const hashes = JSON.parse(await fs.readFile(list, "utf8"));
      hashes["OptiScaler.dll"] = createHash("sha256")
        .update("upgraded")
        .digest("hex");
      await fs.writeFile(path.join(source, "OptiScaler.dll"), "upgraded");
      await fs.writeFile(list, JSON.stringify(hashes));

      // Emulate power loss after the atomic DLL replacement, before the final
      // metadata write. There is no opportunity to roll the transaction back.
      const originalReplace = FsrFiles.prototype.replace;
      const replace = vi
        .spyOn(FsrFiles.prototype, "replace")
        .mockImplementation(async function (this: FsrFiles, ...args) {
          await originalReplace.apply(this, args);
          if (args[0] === proxy) throw new Error("power loss");
        });
      const rollback = vi
        .spyOn(FsrFiles.prototype, "rollback")
        .mockResolvedValue();
      try {
        await expect(applyFsrLite(game, true)).rejects.toThrow("power loss");
      } finally {
        replace.mockRestore();
        rollback.mockRestore();
      }
      expect(await fs.readFile(proxy, "utf8")).toBe("upgraded");
      await fs.writeFile(proxy, "another tool");
      await expect(applyFsrLite(game, resume)).rejects.toThrow("다른 프로그램");
      await fs.writeFile(proxy, "upgraded");
      if (resume) await applyFsrLite(game, true);
      await applyFsrLite(game, false);
      expect(await fs.readFile(proxy, "utf8")).toBe("original user DLL");
      expect(await fs.readFile(opti, "utf8")).toBe("original user INI");
      expect(await fs.readFile(ini, "utf8")).toBe(original);
    },
  );
  it("restores managed values when the game rewrites them in lower case", async () => {
    const original = await fs.readFile(ini, "utf8");
    await applyFsrLite(game, true);
    const changed = (await fs.readFile(ini, "utf8"))
      .replace("DLSS", "dlss")
      .replace("Off", "off")
      .replace("DirectX12", "directx12");
    await fs.writeFile(ini, changed);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(original);
  });
  it("rejects an invalid display snapshot before restoring it into the game INI", async () => {
    await applyFsrLite(game, true);
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
    saved.reflex = { invalid: true };
    await fs.writeFile(manifest, JSON.stringify(saved));
    const enabled = await fs.readFile(ini, "utf8");
    await expect(applyFsrLite(game, false)).rejects.toThrow("복원 정보");
    expect(await fs.readFile(ini, "utf8")).toBe(enabled);
  });
  it("removes grouped DXGI overrides without removing sibling libraries", () => {
    const grouped = "foo,DXGI=n,b;dxgi.dll=b;bar=n";
    expect(fsrLiteOverrides(grouped, false)).toBe("foo=n,b;bar=n");
    expect(fsrLiteOverrides(grouped, true)).toBe("foo=n,b;bar=n;dxgi=n,b");
  });
  it.each([
    "C:\\Game\\PathOfExile_Setup.exe",
    "C:\\Game\\PathOfExile2_Setup.exe",
    "C:\\Game\\POE_Launcher.exe",
    "C:\\Game\\PathOfExile.exe",
    '"C:\\Path of Exile\\POE2_Launcher.exe"',
    '"/proton/bin/wine64"\0"C:\\Path of Exile 2\\PathOfExile_x64.exe"',
    "/proton/bin/wine64-preloader\0C:\\Game\\PathOfExile_x64_KG.exe",
    "/proton/bin/wine\0C:\\Game\\PathOfExile2_Setup.exe",
  ])(
    "blocks FSR and MAKO writes during game or setup process %s",
    async (command) => {
      state.command = command + "\0";
      const original = await fs.readFile(ini, "utf8");
      await expect(applyFsrLite(game, true)).rejects.toThrow("종료한 뒤");
      await expect(applyMakoRenderer("POE2")).rejects.toThrow("종료한 뒤");
      expect(await fs.readFile(ini, "utf8")).toBe(original);
      expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    },
  );

  it.each(["EACCES", "EIO", "EMFILE"])(
    "leaves every file alone when a running process cannot be read (%s)",
    async (code) => {
      state.command = "unreadable";
      state.procError = code;
      const original = await fs.readFile(ini, "utf8");
      await expect(applyFsrLite(game, true)).rejects.toThrow("확인하지 못해");
      await expect(applyMakoRenderer("POE2")).rejects.toThrow("확인하지 못해");
      expect(await fs.readFile(ini, "utf8")).toBe(original);
      expect(await fs.readdir(game)).toEqual(["libxess.dll"]);
    },
  );

  it.each([["ENOENT", false], ["EIO", true]] as const)(
    "skips a process that exited during the scan (%s)",
    async (code, gone) => {
      state.command = "unreadable";
      state.procError = code;
      state.procGone = gone;
      await applyFsrLite(game, true);
      expect(await fs.readFile(ini, "utf8")).not.toBe("");
    },
  );

  it("ignores a game name passed to Steam and unrelated executable suffixes", async () => {
    state.command = "C:\\windows\\steam.exe\0C:\\Game\\PathOfExile_KG.exe\0";
    await applyFsrLite(game, true);
    state.command = "C:\\Game\\otherPathOfExile_KG.exe\0";
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=Vulkan");
  });

  it("rolls back ON and OFF if saving the launcher setting fails", async () => {
    const save = vi.fn(() => {
      throw new Error("settings disk full");
    });
    const toggle = (on: boolean) =>
      applyFsrLite(game, on, "normal", false, "toggle", save);
    const files = [
      ini,
      ...["dxgi.dll", "OptiScaler.ini", ".poe-fsr-lite.json"].map((file) =>
        path.join(game, file),
      ),
    ];
    const read = () =>
      Promise.all(files.map((file) => fs.readFile(file, "utf8")));
    await fs.writeFile(path.join(game, "dxgi.dll"), "original");
    await fs.writeFile(path.join(game, "OptiScaler.ini"), "user");
    const original = await fs.readFile(ini, "utf8");
    await expect(toggle(true)).rejects.toThrow("settings disk full");
    expect(await fs.readFile(ini, "utf8")).toBe(original);
    expect(await fs.readFile(files[1], "utf8")).toBe("original");
    expect(await fs.readFile(files[2], "utf8")).toBe("user");
    await expect(fs.access(files[3])).rejects.toThrow();
    await applyFsrLite(game, true);
    const enabled = await read();
    await expect(toggle(false)).rejects.toThrow("settings disk full");
    expect(await read()).toEqual(enabled);
    expect(save).toHaveBeenCalledTimes(2);
    expect(isGraphicsChangePending()).toBe(false);
  });

  it("saves toggles once on an already enabled install and a missing manifest", async () => {
    const save = vi.fn();
    await applyFsrLite(game, false, "normal", false, "toggle", save);
    expect(save).toHaveBeenCalledOnce();
    await applyFsrLite(game, true);
    await applyFsrLite(game, true, "normal", false, "toggle", save);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("installs before the first game run and retains live edits during same-version repair", async () => {
    await fs.rm(path.dirname(ini), { recursive: true });
    await applyFsrLite(game, true);
    expect(await fs.readFile(ini, "utf8")).toContain("upscale=DLSS");
    expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=DirectX12");
    const optiIni = path.join(game, "OptiScaler.ini");
    await fs.appendFile(optiIni, "\n; saved user preference\n");
    const proxy = path.join(game, "dxgi.dll");
    const oldDate = new Date(2000, 0, 1);
    await fs.utimes(proxy, oldDate, oldDate);
    // A change invalidates the fast path, but repair preserves user settings.
    await applyFsrLite(game, true);
    expect(await fs.readFile(optiIni, "utf8")).toContain(
      "saved user preference",
    );
    const before = await fs.stat(proxy);
    await applyFsrLite(game, true);
    expect((await fs.stat(proxy)).mtimeMs).toBe(before.mtimeMs);
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).not.toContain("renderer_type=");
  });
  it("locks game launch before async path lookup through setting commit", async () => {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const operation = withGraphicsSettingChange(async () => {
      await wait;
      expect(isGraphicsChangePending()).toBe(true);
      await applyFsrLite(game, true);
      expect(isGraphicsChangePending()).toBe(true);
    });
    expect(isGraphicsChangePending()).toBe(true);
    await expect(withGraphicsSettingChange(async () => {})).rejects.toThrow(
      "진행 중",
    );
    finish();
    await operation;
    expect(isGraphicsChangePending()).toBe(false);
  });
  it("releases the setting lock after preparation failure", async () => {
    await expect(
      withGraphicsSettingChange(async () => {
        throw Error("lookup failed");
      }),
    ).rejects.toThrow("lookup failed");
    expect(isGraphicsChangePending()).toBe(false);
  });
  it("resumes OFF after a process interruption has already removed the proxy", async () => {
    await applyFsrLite(game, true);
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const interrupted = JSON.parse(await fs.readFile(manifest, "utf8"));
    interrupted.phase = "disabling";
    await fs.writeFile(manifest, JSON.stringify(interrupted));
    await fs.rm(path.join(game, "dxgi.dll"));
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toContain("upscale=FSR");
    await expect(fs.access(manifest)).rejects.toThrow();
    await applyFsrLite(game, true);
  });
  it.each([null, "original-proxy"])(
    "can disable after external proxy removal with original %s",
    async (prior) => {
      const proxy = path.join(game, "dxgi.dll");
      if (prior) await fs.writeFile(proxy, prior);
      await applyFsrLite(game, true);
      await fs.rm(proxy);
      await applyFsrLite(game, false);
      if (prior) expect(await fs.readFile(proxy, "utf8")).toBe(prior);
      else await expect(fs.access(proxy)).rejects.toThrow();
      expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=Vulkan");
      await expect(
        fs.access(path.join(game, ".poe-fsr-lite.json")),
      ).rejects.toThrow();
    },
  );
  it("keeps the enabled installation intact if a restoration backup is malformed", async () => {
    const manifest = path.join(game, ".poe-fsr-lite.json");
    await applyFsrLite(game, true);
    const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
    saved.originalFiles["OptiScaler.ini"] = "truncated!";
    await fs.writeFile(manifest, JSON.stringify(saved));
    const replace = vi.spyOn(FsrFiles.prototype, "replace");
    try {
      await expect(applyFsrLite(game, false)).rejects.toThrow("복원 정보");
      expect(replace).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
    }
    expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe(
      "proxy",
    );
    expect(
      await fs.readFile(path.join(game, "OptiScaler.ini"), "utf8"),
    ).toContain("Fsr4Update=true");
    expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toEqual(saved);
  });
  it("rejects a truncated but valid base64 backup and supports legacy snapshots", async () => {
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const proxy = path.join(game, "dxgi.dll");
    await fs.writeFile(proxy, "previous-proxy");
    await applyFsrLite(game, true);
    const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
    const original = saved.originalFiles["dxgi.dll"];
    saved.originalFiles["dxgi.dll"] = original.slice(0, -4);
    await fs.writeFile(manifest, JSON.stringify(saved));
    await expect(applyFsrLite(game, false)).rejects.toThrow("복원 정보");
    expect(await fs.readFile(proxy, "utf8")).toBe("proxy");

    saved.originalFiles["dxgi.dll"] = original;
    delete saved.originalHashes;
    await fs.writeFile(manifest, JSON.stringify(saved));
    await applyFsrLite(game, false);
    expect(await fs.readFile(proxy, "utf8")).toBe("previous-proxy");
  });
  it("round-trips a mixed-case DISPLAY section without adding duplicates or changing CRLF", async () => {
    const original =
      "\uFEFF[Display]\r\nUpscale=FSR\r\nReflex_Mode=On\r\nRenderer_Type=Vulkan\r\n[Other]\r\nupscale=NIS\r\n";
    await fs.writeFile(ini, original);
    await applyFsrLite(game, true);
    expect(await fs.readFile(ini, "utf8")).toBe(
      original
        .replace("FSR", "DLSS")
        .replace("On", "Off")
        .replace("Vulkan", "DirectX12"),
    );
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(original);
  });
  it("repeats ON/OFF, preserves original XeSS and restores only managed settings", async () => {
    for (let i = 0; i < 2; i++) {
      await applyFsrLite(game, true);
      const enabled = await fs.readFile(ini, "utf8");
      expect(enabled).toContain("reflex_mode=Off");
      expect(enabled).toContain("renderer_type=DirectX12");
      expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe(
        "proxy",
      );
      await fs.writeFile(
        ini,
        enabled
          .replace("texture_quality=High", "texture_quality=Low")
          .replace("renderer_type=DirectX12", "renderer_type=Vulkan"),
      );
      await applyFsrLite(game, true);
      expect(await fs.readFile(ini, "utf8")).toContain(
        "renderer_type=DirectX12",
      );
      await applyFsrLite(game, false);
      expect(await fs.readFile(ini, "utf8")).toContain(
        "upscale=FSR\nreflex_mode=On\ntexture_quality=Low\nrenderer_type=Vulkan",
      );
      await expect(fs.access(path.join(game, "dxgi.dll"))).rejects.toThrow();
      expect(await fs.readFile(path.join(game, "libxess.dll"), "utf8")).toBe(
        "original-xess",
      );
    }
  });
  it("records the previous renderer on an existing FSR Lite installation", async () => {
    const manifest = path.join(game, ".poe-fsr-lite.json");
    const previousIni = await fs.readFile(ini, "utf8");
    await applyFsrLite(game, true);
    const older = JSON.parse(await fs.readFile(manifest, "utf8"));
    delete older.renderer;
    await fs.writeFile(manifest, JSON.stringify(older));
    await fs.writeFile(ini, previousIni);

    await applyFsrLite(game, true);
    expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=DirectX12");
    await applyFsrLite(game, false);
    expect(await fs.readFile(ini, "utf8")).toBe(previousIni);
  });
  it("rolls back a failed write and permits retry", async () => {
    state.failIni = true;
    await expect(applyFsrLite(game, true)).rejects.toThrow("disk error");
    await expect(fs.access(path.join(game, "dxgi.dll"))).rejects.toThrow();
    expect(await fs.readFile(ini, "utf8")).toContain("upscale=FSR");
    expect(await fs.readFile(ini, "utf8")).toContain("renderer_type=Vulkan");
    await applyFsrLite(game, true);
  });
  it("restores preexisting payload files after a failed install without retaining a stale backup", async () => {
    const payload = path.join(game, "POE-FSR-Lite");
    await fs.mkdir(payload);
    const userFile = path.join(payload, "OptiScaler.ini");
    await fs.writeFile(userFile, "existing file");
    state.failIni = true;
    await expect(applyFsrLite(game, true)).rejects.toThrow("disk error");
    expect(await fs.readdir(payload)).toEqual(["OptiScaler.ini"]);
    expect(await fs.readFile(userFile, "utf8")).toBe("existing file");
    await expect(
      fs.access(path.join(game, ".poe-fsr-lite.json")),
    ).rejects.toThrow();
  });
  it("keeps unrelated files across repairs, preserving a modified payload under a unique name", async () => {
    const payload = path.join(game, "POE-FSR-Lite");
    await fs.mkdir(payload);
    const extra = path.join(payload, "custom.ini");
    await fs.writeFile(extra, "unmanaged");
    await fs.writeFile(path.join(payload, "OptiScaler.ini"), "other tool");
    await applyFsrLite(game, true);
    await applyFsrLite(game, false);
    await applyFsrLite(game, true);
    expect(await fs.readFile(extra, "utf8")).toBe("unmanaged");
    const preserved = (await fs.readdir(payload)).filter((name) =>
      name.startsWith("OptiScaler.ini.user-"),
    );
    expect(preserved).toHaveLength(1);
    expect(await fs.readFile(path.join(payload, preserved[0]), "utf8")).toBe(
      "other tool",
    );
  });
  it("resets every ON from the packaged defaults and restores the pre-install INI on OFF", async () => {
    const opti = path.join(game, "OptiScaler.ini");
    const cache = path.join(game, ".poe-fsr-lite-user.ini");
    const template = await fs.readFile(
      path.join(temporary, "assets/fsr-lite/OptiScaler.ini"),
      "utf8",
    );
    const expected = fsrLiteSettings(template);
    await fs.writeFile(opti, "other installation");
    await fs.writeFile(cache, "[User]\nLegacy=1\n");
    for (let i = 0; i < 2; i++) {
      await applyFsrLite(game, true, "normal", false, "toggle");
      expect(await fs.readFile(opti, "utf8")).toBe(expected);
      await fs.appendFile(opti, "\n[User]\nKeep=1\n");
      await applyFsrLite(game, false, "normal", false, "toggle");
      expect(await fs.readFile(opti, "utf8")).toBe("other installation");
      expect(await fs.readFile(cache, "utf8")).toBe("[User]\nLegacy=1\n");
    }
  });
  it("honors an explicit ON even if a matching enabled manifest is still present", async () => {
    await applyFsrLite(game, true);
    const file = path.join(game, "OptiScaler.ini");
    const original = await fs.readFile(file, "utf8");
    const edited =
      original.replace("Fsr4ForceEnableInt8=3", "Fsr4ForceEnableInt8=1") +
      "\n[User]\nOld=1\n";
    await fs.writeFile(file, edited);
    await applyFsrLite(game, true);
    expect(await fs.readFile(file, "utf8")).toBe(original + "\n[User]\nOld=1\n");
    await applyFsrLite(game, true, "normal", false, "toggle");
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });
  it.each([false, true])("repairs shutdown changes before a second FSR launch (missing proxy=%s)", async missing => {
    const file = path.join(game, "OptiScaler.ini");
    await fs.writeFile(file, "pre-FSR");
    await applyFsrLite(game, true, "normal", false, "toggle");
    const defaults = await fs.readFile(file, "utf8");
    const proxy = path.join(game, "dxgi.dll");
    if (missing) await fs.unlink(proxy);
    const edited = defaults
      .replace("Dx12Upscaler=fsr31", "Dx12Upscaler=auto")
      .replace("Enabled=false", "Enabled=true")
      .replace("Fsr4Update=true", "Fsr4Update=false")
      .replace("UpscalerIndex=0", "UpscalerIndex=auto")
      .replace(/FfxDx12SRPath=.*/, "FfxDx12SRPath=missing.dll")
      .replace("Fsr4ForceEnableInt8=3", "Fsr4ForceEnableInt8=auto");
    await fs.writeFile(file, edited);
    await applyFsrLite(game, true);
    expect(await fs.readFile(file, "utf8")).toBe(defaults);
    await fs.writeFile(file, "[FSR]\n\0bad");
    await applyFsrLite(game, true);
    expect(await fs.readFile(file, "utf8")).toBe(defaults);
    await applyFsrLite(game, false);
    expect(await fs.readFile(file, "utf8")).toBe("pre-FSR");
  });
  it.each([undefined, "previous-preset"])(
    "updates an enabled installation once without replacing DLLs (old defaults %s)",
    async (oldId) => {
      const file = path.join(game, "OptiScaler.ini");
      const manifest = path.join(game, ".poe-fsr-lite.json");
      const dll = path.join(game, "dxgi.dll");
      await fs.writeFile(file, "pre-install");
      await applyFsrLite(game, true);
      const expected = await fs.readFile(file, "utf8");
      const original = JSON.parse(await fs.readFile(manifest, "utf8"));
      const before = (await fs.stat(dll)).mtimeMs;
      await fs.writeFile(
        manifest,
        JSON.stringify({
          ...original,
          defaultsId: oldId,
          trial: { OverrideVsync: "true" },
        }),
      );
      await fs.writeFile(
        file,
        "[FSR]\nFsr4ForceEnableInt8=1\n[Old]\nStale=true\n",
      );
      await applyFsrLite(game, true, "debug");
      const debug = await fs.readFile(file, "utf8");
      expect(debug).toBe(expected.replace("LogLevel=2", "LogLevel=1"));
      const updated = JSON.parse(await fs.readFile(manifest, "utf8"));
      expect(updated.defaultsId).toMatch(/^[a-f0-9]{64}$/);
      expect(updated.defaultsId).toBe(original.defaultsId);
      expect(updated.trial).toBeUndefined();
      expect(updated.owned["OptiScaler.ini"]).toBe(
        createHash("sha256").update(debug).digest("hex"),
      );
      await fs.appendFile(file, "\n[User]\nNew=1\n");
      await applyFsrLite(game, true);
      expect(await fs.readFile(file, "utf8")).toBe(
        expected + "\n[User]\nNew=1\n",
      );
      const oldDate = new Date(2000, 0, 1);
      for (const f of [file, manifest]) await fs.utimes(f, oldDate, oldDate);
      await applyFsrLite(game, true);
      for (const f of [file, manifest])
        expect((await fs.stat(f)).mtimeMs).toBe(oldDate.getTime());
      expect((await fs.stat(dll)).mtimeMs).toBe(before);
      await applyFsrLite(game, false);
      expect(await fs.readFile(file, "utf8")).toBe("pre-install");
    },
  );
  it("uses an updated bundled template while FSR stays on and preserves the original backup", async () => {
    const file = path.join(game, "OptiScaler.ini");
    const source = path.join(temporary, "assets/fsr-lite");
    const list = path.join(source, "hashes.json");
    const template = "[New]\nOption=true\n[FSR]\nUpscalerIndex=auto\n";
    await fs.writeFile(file, "original");
    await applyFsrLite(game, true);
    await fs.appendFile(file, "\n[Old]\nStale=1\n");
    const hashes = JSON.parse(await fs.readFile(list, "utf8"));
    hashes["OptiScaler.ini"] = createHash("sha256")
      .update(template)
      .digest("hex");
    await fs.writeFile(path.join(source, "OptiScaler.ini"), template);
    await fs.writeFile(list, JSON.stringify(hashes));
    await applyFsrLite(game, true);
    expect(await fs.readFile(file, "utf8")).toBe(fsrLiteSettings(template));
    await applyFsrLite(game, false);
    expect(await fs.readFile(file, "utf8")).toBe("original");
  });
  it("keeps an update pending on invalid defaults or interrupted writes and retries it", async () => {
    const template = path.join(temporary, "assets/fsr-lite/OptiScaler.ini");
    const source = await fs.readFile(template, "utf8");
    const file = path.join(game, "OptiScaler.ini");
    const manifest = path.join(game, ".poe-fsr-lite.json");
    await applyFsrLite(game, true);
    const old = JSON.parse(await fs.readFile(manifest, "utf8"));
    delete old.defaultsId;
    await fs.writeFile(manifest, JSON.stringify(old));
    await fs.writeFile(file, "old settings");
    await fs.writeFile(ini, "[DISPLAY]\nrenderer_type=Vulkan\n");
    const snapshot = () =>
      Promise.all([file, manifest, ini].map((f) => fs.readFile(f, "utf8")));
    const before = await snapshot();
    await fs.writeFile(template, "broken");
    await expect(applyFsrLite(game, true)).rejects.toThrow("검증 실패");
    expect(await snapshot()).toEqual(before);
    await fs.writeFile(template, source);
    state.failIni = true;
    await expect(applyFsrLite(game, true)).rejects.toThrow("disk error");
    expect(await snapshot()).toEqual(before);
    await applyFsrLite(game, true);
    expect(await fs.readFile(file, "utf8")).toBe(fsrLiteSettings(source));
  });
  it("preserves every original on a short fast-path write, including log mode and manifest", async () => {
    await applyFsrLite(game, true);
    await fs.writeFile(
      ini,
      "[DISPLAY]\nrenderer_type=Vulkan\ntexture_quality=Low\n",
    );
    const files = [
      ini,
      path.join(game, "OptiScaler.ini"),
      path.join(game, ".poe-fsr-lite.json"),
    ];
    const read = () =>
      Promise.all(files.map((file) => fs.readFile(file, "utf8")));
    const before = await read();
    state.failIni = true;
    await expect(applyFsrLite(game, true, "debug")).rejects.toThrow(
      "disk error",
    );
    expect(await read()).toEqual(before);
    await applyFsrLite(game, true);
    expect(await fs.readFile(ini, "utf8")).toContain("texture_quality=Low");
  });
  it("rolls back all files after failed OFF and retries without losing settings", async () => {
    await applyFsrLite(game, true);
    const opti = path.join(game, "OptiScaler.ini");
    await fs.appendFile(opti, "\n[User]\nKeep=1\n");
    const files = [
      opti,
      ini,
      path.join(game, "dxgi.dll"),
      path.join(game, ".poe-fsr-lite.json"),
    ];
    const read = () =>
      Promise.all(files.map((file) => fs.readFile(file, "utf8")));
    const before = await read();
    state.failIni = true;
    await expect(applyFsrLite(game, false)).rejects.toThrow("disk error");
    expect(await read()).toEqual(before);
    await applyFsrLite(game, false);
    await expect(
      fs.access(path.join(game, ".poe-fsr-lite-user.ini")),
    ).rejects.toThrow();
    await applyFsrLite(game, true);
    expect(await fs.readFile(opti, "utf8")).not.toContain("Keep=1");
  });
  it("preserves user changes and originally absent display keys on OFF", async () => {
    await fs.writeFile(ini, "[DISPLAY]\ntexture_quality=Low\n");
    await applyFsrLite(game, true);
    await fs.writeFile(
      ini,
      (await fs.readFile(ini, "utf8")).replace("upscale=DLSS", "upscale=NIS"),
    );
    await applyFsrLite(game, false);
    const disabled = await fs.readFile(ini, "utf8");
    expect(disabled).toContain("upscale=NIS");
    expect(disabled).not.toContain("reflex_mode");
    expect(disabled).not.toContain("renderer_type");
  });
  it("does not confirm ON for a replacement proxy with the same size and timestamp", async () => {
    const file = path.join(game, "dxgi.dll");
    const manifest = path.join(game, ".poe-fsr-lite.json");
    await applyFsrLite(game, true);
    const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
    const date = new Date(2000, 0, 1);
    await fs.utimes(file, date, date);
    const { size, mtimeMs } = await fs.stat(file);
    saved.files["dxgi.dll"] = String(size) + ":" + mtimeMs;
    await fs.writeFile(manifest, JSON.stringify(saved));
    await fs.writeFile(file, "third");
    await fs.utimes(file, date, date);
    const save = vi.fn();
    await expect(
      applyFsrLite(game, true, "normal", false, "toggle", save),
    ).rejects.toThrow("다른 프로그램");
    expect(save).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe("third");
  });

  it("restores an existing proxy and refuses to overwrite a later foreign change", async () => {
    await fs.writeFile(path.join(game, "dxgi.dll"), "original-proxy");
    await applyFsrLite(game, true);
    await fs.writeFile(path.join(game, "dxgi.dll"), "foreign-change");
    await expect(applyFsrLite(game, false)).rejects.toThrow("다른 프로그램");
    expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe(
      "foreign-change",
    );
    await fs.writeFile(path.join(game, "dxgi.dll"), "proxy");
    await applyFsrLite(game, false);
    expect(await fs.readFile(path.join(game, "dxgi.dll"), "utf8")).toBe(
      "original-proxy",
    );
  });
  it("refuses changes while the game is running", async () => {
    state.running = true;
    await expect(applyFsrLite(game, true)).rejects.toThrow("종료한 뒤");
    await expect(fs.access(path.join(game, "dxgi.dll"))).rejects.toThrow();
  });
  it("selects Lite without OptiScaler FG or Reflex interception", () => {
    const text = fsrLiteSettings("");
    expect(text).toContain("UpscalerIndex=0");
    expect(text).toContain("OverrideNvapiDll=false");
    expect(text).toContain("[FrameGen]\nEnabled=false");
    expect(text).toContain("POE-FSR-Lite\\amd_fidelityfx_upscaler_dx12.dll");
    expect(fsrLiteOverrides("foo=n;dxgi=b", true)).toBe("foo=n;dxgi=n,b");
    expect(fsrLiteOverrides("foo=n;dxgi=n,b", false)).toBe("foo=n");
  });
});
it("migrates existing Debug settings and restores trial overrides without replacing the DLL", async () => {
  await applyFsrLite(game, true);
  const file = path.join(game, "OptiScaler.ini");
  const read = () => fs.readFile(file, "utf8");
  const dll = path.join(game, "dxgi.dll");
  const before = (await fs.stat(dll)).mtimeMs;
  const original = await read();
  expect(original).toContain("LogLevel=2");
  expect(original).toContain("LogAsync=true");
  expect(original).toContain("LogAsyncThreads=1");
  await fs.writeFile(
    file,
    original.replace("LogLevel=2", "LogLevel=1") +
      "\n[V-Sync]\nOverrideVsync=auto\nForceVsync=true\nSyncInterval=auto\n[UpscaleRatio]\nUpscaleRatioOverrideEnabled=false\nUpscaleRatioOverrideValue=1.45\n",
  );
  await applyFsrLite(game, true);
  expect(await read()).toContain("LogLevel=2");
  await applyFsrLite(game, true, "debug");
  expect(await read()).toContain("LogLevel=1");
  expect(await read()).toContain("ForceVsync=true");
  expect(await read()).toContain("UpscaleRatioOverrideValue=1.45");
  const manifest = path.join(game, ".poe-fsr-lite.json");
  const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
  saved.trial = {
    OverrideVsync: "auto",
    ForceVsync: "true",
    UpscaleRatioOverrideValue: "1.45",
    UpscaleRatioOverrideEnabled: "false",
  };
  await fs.writeFile(manifest, JSON.stringify(saved));
  await fs.writeFile(
    file,
    (await read())
      .replace("OverrideVsync=auto", "OverrideVsync=true")
      .replace("ForceVsync=true", "ForceVsync=false")
      .replace("Value=1.45", "Value=1.7")
      .replace("Enabled=false\nUpscaleRatio", "Enabled=true\nUpscaleRatio"),
  );
  await applyFsrLite(game, true);
  expect(await read()).toContain("LogLevel=2");
  expect(await read()).toContain("OverrideVsync=auto");
  expect(await read()).toContain("ForceVsync=true");
  expect(JSON.parse(await fs.readFile(manifest, "utf8")).trial).toBeUndefined();
  expect(await read()).toContain("UpscaleRatioOverrideValue=1.45");
  expect(await read()).toContain("UpscaleRatioOverrideEnabled=false");
  expect((await fs.stat(dll)).mtimeMs).toBe(before);
});
it("distinguishes a library and supported model from the active model", async () => {
  const { optiEvidence, selectOpti } = await import("../game/opti-diagnostics");
  const info = optiEvidence(
    "INT8 Lite: true\nFFX upscaler [0]: 4.1.2, id: 123\nCreating new fsr31 upscaler",
  );
  expect(info).toContain("FFX[0] 4.1.2");
  expect(info).toContain("활성 모델 미확인");
  expect(info).not.toContain("성공");
  const verified = optiEvidence(
    "Active model: FSR4L-i8\nInput Resolution: 752x470\nUpscaling done: true",
  );
  expect(verified).toContain("활성 모델 FSR4L-i8");
  expect(verified).toContain("752x470");
  expect(verified).toContain("성공");
  for (const mode of ["vsync", "balanced", "arbitrary"])
    expect(() => selectOpti(mode)).toThrow();
});
