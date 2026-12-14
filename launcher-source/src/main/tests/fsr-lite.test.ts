// @vitest-environment node
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFsrLite,
  fsrLiteOverrides,
  fsrLiteSettings,
  isFsrLiteChangePending,
  withFsrLiteSettingChange,
} from "../game/fsr-lite";

import type * as FileSystem from "node:fs/promises";

const state = vi.hoisted(() => ({
  documents: "",
  running: false,
  failIni: false,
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
        ? Promise.resolve(state.running ? ["123"] : [])
        : Reflect.apply(actual.readdir, actual, [file, ...args]),
    readFile: (file: string, ...args: unknown[]) =>
      file === "Z:\\proc\\123\\cmdline"
        ? Promise.resolve(
            Buffer.from("C:\\Game\\PathOfExile_KG.exe\0secret-token"),
          )
        : Reflect.apply(actual.readFile, actual, [file, ...args]),
    writeFile: (file: string, ...args: unknown[]) => {
      if (state.failIni && file.endsWith("poe2_production_Config.ini")) {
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
  state.failIni = false;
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
    "amd_fidelityfx_upscaler_dx12.dll": "lite",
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

describe("FSR Lite installation ownership", () => {
  it("installs before the first game run and retains saved OptiScaler settings", async () => {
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
    const operation = withFsrLiteSettingChange(async () => {
      await wait;
      expect(isFsrLiteChangePending()).toBe(true);
      await applyFsrLite(game, true);
      expect(isFsrLiteChangePending()).toBe(true);
    });
    expect(isFsrLiteChangePending()).toBe(true);
    await expect(withFsrLiteSettingChange(async () => {})).rejects.toThrow(
      "진행 중",
    );
    finish();
    await operation;
    expect(isFsrLiteChangePending()).toBe(false);
  });
  it("releases the setting lock after preparation failure", async () => {
    await expect(
      withFsrLiteSettingChange(async () => {
        throw Error("lookup failed");
      }),
    ).rejects.toThrow("lookup failed");
    expect(isFsrLiteChangePending()).toBe(false);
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
  it("keeps OptiScaler preferences across toggles without overwriting the pre-install INI", async () => {
    const opti = path.join(game, "OptiScaler.ini");
    await fs.writeFile(opti, "other installation");
    await applyFsrLite(game, true);
    await fs.appendFile(opti, "\n[User]\nKeep=1\n");
    await applyFsrLite(game, false);
    expect(await fs.readFile(opti, "utf8")).toBe("other installation");
    await applyFsrLite(game, true);
    expect(await fs.readFile(opti, "utf8")).toContain("Keep=1");
    await applyFsrLite(game, false);
    expect(await fs.readFile(opti, "utf8")).toBe("other installation");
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
    await applyFsrLite(game, true);
    expect(await fs.readFile(opti, "utf8")).toContain("Keep=1");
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
