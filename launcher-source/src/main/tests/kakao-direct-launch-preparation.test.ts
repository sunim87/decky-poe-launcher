// @vitest-environment node
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as NodeFs from "node:fs";

const mocks = vi.hoisted(() => ({
  userData: "",
  hostId: "1".repeat(32),
  runtimeId: "",
  cache: vi.fn(async (): Promise<string[]> => []),
  installPath: vi.fn(async () => "C:\\Game"),
  resolution: vi.fn(),
  stat: vi.fn(),
  isolation: vi.fn(async () => false),
  storage: vi.fn(),
  fsrChanging: false,
  fsr: vi.fn(),
  mako: vi.fn(),
  sound: vi.fn(),
  exists: vi.fn((_file: string) => true),
  spawn: vi.fn(),
  starterRead: vi.fn(),
  dialog: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../game/computer-hardware-id", () => ({ ensureComputerHardwareId: vi.fn(async () => undefined) }));
vi.mock("../game/graphics-cache", () => ({ graphicsCacheArgs: mocks.cache }));
vi.mock("../game/fsr-patch", () => ({ needsPatchIsolation: mocks.isolation }));
vi.mock("../game/patch-storage", () => ({ checkPatchStorage: mocks.storage }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof NodeFs>();
  return {
    ...real, rmSync: vi.fn(real.rmSync), renameSync: vi.fn(real.renameSync),
    readFileSync: (file: string, encoding: BufferEncoding) => {
      if (file === "Z:\\run\\host\\etc\\machine-id") return mocks.hostId;
      if (file === "Z:\\etc\\machine-id") return mocks.runtimeId;
      return real.readFileSync(file, encoding);
    },
    existsSync: mocks.exists, statSync: mocks.stat, promises: { readFile: mocks.starterRead },
  };
});
vi.mock("../game/official-starter", async () => ({
  pcStarter: "C:\\Starter.exe",
  pcStarterHash: (await import("node:crypto")).createHash("sha256").update("fixture").digest("hex"),
}));
vi.mock("electron", () => ({ app: { getPath: () => mocks.userData }, dialog: { showMessageBox: mocks.dialog } }));
vi.mock("../game/frame-generation", () => ({
  prepareFrameGeneration: mocks.prepare,
}));
vi.mock("../game/fsr-lite", () => ({
  applyFsrLite: mocks.fsr,
  applyMakoRenderer: mocks.mako,
  isGraphicsChangePending: () => mocks.fsrChanging,
}));
vi.mock("../game/GameSetupInstaller", () => ({
  runGameSetupInstaller: vi.fn(),
}));
vi.mock("../utils/registry", () => ({
  resolveGameInstallPath: mocks.resolution,
}));
vi.mock("../utils/logger", () => ({
  getLogHistory: () => [],
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/poe-sound-config", () => ({ applyPoe1QuietSound: mocks.sound }));

beforeEach(async () => {
  mocks.fsrChanging = false;
  vi.resetModules();
  vi.clearAllMocks();
  mocks.exists.mockReset();
  mocks.installPath.mockReset();
  mocks.stat.mockReset().mockImplementation((file: string) =>
    mocks.exists(file) ? { isFile: () => true, size: 512 } : undefined,
  );
  mocks.resolution.mockReset().mockImplementation(async () => ({
    path: await mocks.installPath(), diagnostics: [],
  }));
  const { watchKakao } = await import("../game/poe1-navigation");
  watchKakao("POE2");
  mocks.prepare.mockResolvedValue({ env: {} });
  mocks.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});

describe("Kakao handoff diagnostics", () => {
  describe("remembering a completed PC check", () => {
    const page = () => "https://security-center.kakaogames.com/verification";
    const frame = {};
    const config = { activeGame: "POE2", serviceChannel: "Kakao Games", kakaoAccountId: "ExampleAccount" };
    const context = { getConfig: () => config, disableValidationMode: vi.fn() } as never;

    beforeEach(async () => {
      config.activeGame = "POE2";
      mocks.hostId = "1".repeat(32);
      mocks.runtimeId = "";
      mocks.userData = await fs.mkdtemp(path.join(tmpdir(), "pc-flow-"));
      vi.stubEnv("WINEPREFIX", "/profile/one");
      mocks.starterRead.mockResolvedValue(Buffer.from("fixture"));
      mocks.dialog.mockReset().mockResolvedValue({ response: 1 });
      mocks.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      mocks.dialog.mockReset();
      await fs.rm(mocks.userData, { recursive: true, force: true });
      mocks.userData = "";
    });

    it.each([["POE1", "poe"], ["POE1", "poe1"], ["POE2", "poe2"]] as const)(
      "remembers a verified launch across Electron restarts for %s (%s)", async (game, code) => {
        const { watchKakao, onKakaoClientStart } = await import("../game/poe1-navigation");
        const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
        const { pcScope, hasPCAutoProceed } = await import("../game/pc-auto-proceed");
        config.activeGame = game;
        watchKakao(game);
        expect(await preparePCVerification(context, frame, page)).toBe(true);
        expect(mocks.dialog).toHaveBeenCalledOnce();
        expect(mocks.dialog.mock.calls[0].at(-1).detail).toContain("모든 카카오 계정");
        await launchKakaoGameDirect(context, "kakaogamesstarter://pcverifyV2|live", page, frame);
        expect(hasPCAutoProceed(pcScope(config.kakaoAccountId))).toBe(false);
        const pageCode = game === "POE1" ? "poe" : "poe2";
        await launchKakaoGameDirect(context, "kakaogamesstarter://" + encodeURIComponent(code + "|live|Game.exe|token|user"),
          () => "https://pubsvc.kakaogames.com/gamestart/" + pageCode + ".html", frame);
        expect(hasPCAutoProceed(pcScope(config.kakaoAccountId))).toBe(false);
        onKakaoClientStart(game);
        expect(hasPCAutoProceed(pcScope(config.kakaoAccountId))).toBe(true);
        vi.resetModules();
        const nextAttempt = (await import("../game/poe1-navigation")).watchKakao(game);
        const pc = await import("../game/pc-auto-proceed");
        nextAttempt.loginRequired(pc.invalidatePCRequests);
        const other = { getConfig: () => ({ ...config, kakaoAccountId: "AnotherAccount" }) } as never;
        const next = await import("../game/KakaoDirectLaunch");
        expect(await next.preparePCVerification(other, frame, page)).toBe(true);
        await next.launchKakaoGameDirect(other, "kakaogamesstarter://pcverifyV2|live", page, frame);
        expect(nextAttempt.preparation.kakao?.summary(String)).toContain("기기 설정으로 자동 진행");
        expect(mocks.dialog).toHaveBeenCalledOnce();
        expect(mocks.spawn).toHaveBeenLastCalledWith("C:\\Starter.exe", ["kakaogamesstarter://pcverifyV2|live"], expect.anything());
      });

    it.each(["retry", "another patch", "ready", "expired", "manual", "logout", "revoked", "account", "prefix", "other game", "no client", "unknown account", "second retry"])(
      "scopes the launcher prompt after an isolated patch (%s)", async reason => {
        const { watchKakao, onKakaoClientStart } = await import("../game/poe1-navigation");
        const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
        const pc = await import("../game/pc-auto-proceed");
        const settings = { ...config, fsrLiteEnabled: true, kakaoAccountId: reason === "unknown account" ? "" : config.kakaoAccountId };
        const ctx = { getConfig: () => settings, disableValidationMode: vi.fn() } as never;
        const start = (token: string) => launchKakaoGameDirect(ctx, "kakaogamesstarter://POE2|live|Game.exe|" + token + "|user",
          () => "https://pathofexile2.kakaogames.com/main", frame);
        const patch = watchKakao("POE2");
        expect(await preparePCVerification(ctx, frame, page)).toBe(true);
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
        expect(patch.preparation.kakao?.summary(String)).toContain("런처에서 직접 동의");
        mocks.isolation.mockResolvedValueOnce(true);
        await start("first");
        if (reason !== "no client") onKakaoClientStart("POE2", 42);
        expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
        if (reason === "ready") {
          patch.clientReady(43);
          expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
          patch.clientReady(42);
          expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(true);
          return;
        }
        if (reason === "account") settings.kakaoAccountId = "Other";
        if (reason === "prefix") vi.stubEnv("WINEPREFIX", "/profile/two");
        if (reason === "revoked") pc.clearPCAutoProceed();
        if (reason === "other game") watchKakao("POE1");
        if (reason === "second retry") watchKakao("POE2");
        const retry = watchKakao("POE2");
        if (reason === "manual") retry.requireManualPC();
        if (reason === "logout") retry.loginRequired(pc.invalidatePCRequests);
        const now = vi.spyOn(performance, "now");
        if (reason === "expired") now.mockReturnValue(Number.MAX_SAFE_INTEGER);
        try {
          expect(await preparePCVerification(ctx, frame, page)).toBe(true);
        } finally { now.mockRestore(); }
        const reuse = reason === "retry" || reason === "another patch";
        expect(mocks.dialog).toHaveBeenCalledTimes(reuse ? 1 : 2);
        if (!reuse) return;
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|retry", page, frame);
        expect(retry.preparation.kakao?.summary(String)).toContain("패치 직후 동의 재사용");
        expect(mocks.spawn).toHaveBeenLastCalledWith("C:\\Starter.exe", ["kakaogamesstarter://pcverifyV2|retry"], expect.anything());
        if (reason === "another patch") mocks.isolation.mockResolvedValueOnce(true);
        await start("fresh");
        expect(mocks.spawn.mock.calls.at(-1)?.[1]).toContain("fresh");
        expect(retry.preparation.kakao?.summary(String)).not.toMatch(/fresh|ExampleAccount|pcverifyV2/);
        expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
        onKakaoClientStart("POE2", 44);
        if (reason === "another patch") {
          watchKakao("POE2");
          expect(await preparePCVerification(ctx, frame, page)).toBe(true);
          expect(mocks.dialog).toHaveBeenCalledTimes(2);
          return;
        }
        expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(true);
      },
    );

    it.each(["ready first", "ready last", "overlap", "wrong PID", "replaced PID", "reused PID", "logout", "revoked", "superseded"])(
      "remembers one isolated POE2 launch whichever event arrives first (%s)", async reason => {
        const nav = await import("../game/poe1-navigation");
        const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
        const pc = await import("../game/pc-auto-proceed");
        const settings = { ...config, fsrLiteEnabled: true };
        const ctx = { getConfig: () => settings, disableValidationMode: vi.fn() } as never;
        const attempt = nav.watchKakao("POE2");
        expect(await preparePCVerification(ctx, frame, page)).toBe(true);
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
        const remember = vi.spyOn(attempt.pcCheck!, "remember");
        mocks.isolation.mockResolvedValueOnce(true);
        const spawn = mocks.spawn.getMockImplementation()!;
        mocks.spawn.mockImplementationOnce((...args: unknown[]) => {
          // Both process events precede the child's spawn notification.
          nav.onKakaoClientStart("POE2", 42);
          if (reason === "overlap") nav.onKakaoClientReady(42, undefined);
          else if (reason === "wrong PID") nav.onKakaoClientReady(43, 43);
          else if (reason !== "ready last") nav.onKakaoClientReady(42, 42);
          if (reason === "replaced PID") nav.onKakaoClientStart("POE2", 44);
          if (reason === "reused PID") nav.onKakaoClientStart("POE2", 42);
          if (reason === "revoked") pc.clearPCAutoProceed();
          if (reason === "logout") pc.invalidatePCRequests();
          if (reason === "superseded") nav.watchKakao("POE2");
          return spawn(...args);
        });
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://POE2|live|Game.exe|token|user",
          () => "https://pathofexile2.kakaogames.com/main", frame);
        const saved = () => pc.hasPCAutoProceed(pc.pcScope());
        expect(saved()).toBe(reason === "ready first");
        if (["ready last", "overlap", "reused PID"].includes(reason)) {
          nav.onKakaoClientReady(42, 42);
          expect(saved()).toBe(true);
        }
        if (reason === "replaced PID") {
          nav.onKakaoClientReady(42, 42);
          expect(saved()).toBe(false);
          nav.onKakaoClientReady(44, 44);
          expect(saved()).toBe(true);
        }
        nav.onKakaoClientReady(42, 42);
        // Revocation and logout reject the saved scope, and a new attempt never asks.
        expect(saved()).toBe(!["logout", "revoked", "superseded"].includes(reason));
        expect(remember).toHaveBeenCalledTimes(reason === "superseded" ? 0 : 1);
      },
    );

    it.each(["phone", "untrusted handoff", "failed registration retry", "declined retry", "unavailable retry", "patch", "revoked", "superseded"])(
      "does not remember %s even with a client start notification", async reason => {
        const { watchKakao, onKakaoClientStart } = await import("../game/poe1-navigation");
        const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
        const { pcScope, clearPCAutoProceed, hasPCAutoProceed } = await import("../game/pc-auto-proceed");
        const attempt = watchKakao("POE2");
        const settings = { ...config, fsrLiteEnabled: reason === "patch" };
        const ctx = { getConfig: () => settings, disableValidationMode: vi.fn() } as never;
        expect(await preparePCVerification(ctx, frame, page)).toBe(true);
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
        expect(attempt.pcCheck).toBeDefined();
        if (reason === "phone") attempt.requireManualPC();
        if (reason === "failed registration retry")
          await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcregisterV2|live", () => "", frame);
        if (reason === "declined retry" || reason === "unavailable retry") {
          if (reason === "declined retry") mocks.dialog.mockResolvedValueOnce({ response: 0 });
          else mocks.starterRead.mockRejectedValueOnce(new Error("unavailable"));
          expect(await preparePCVerification(ctx, frame, page)).toBe(false);
        }
        if (reason === "patch") mocks.isolation.mockResolvedValueOnce(true);
        const origin = reason === "untrusted handoff" ? "https://example.org" : "https://pathofexile2.kakaogames.com/main";
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://POE2|live|Game.exe|token|user", () => origin, frame);
        expect(attempt.spawned).toBe(true);
        if (reason === "revoked") clearPCAutoProceed();
        if (reason === "superseded") watchKakao("POE2");
        onKakaoClientStart("POE2");
        expect(hasPCAutoProceed(pcScope(settings.kakaoAccountId))).toBe(false);
      },
    );

    it("stores only a local device digest and rejects malformed or revoked records", async () => {
      const { pcScope, rememberPCAutoProceed, clearPCAutoProceed, hasPCAutoProceed } = await import("../game/pc-auto-proceed");
      const scope = pcScope(config.kakaoAccountId)!;
      const marker = path.join(mocks.userData, "kakao-pc-auto");
      rememberPCAutoProceed(scope);
      const saved = await fs.readFile(marker, "utf8");
      expect(saved).toMatch(/^v2:[0-9a-f]{64}$/);
      expect(saved).not.toContain(mocks.hostId);
      expect(saved).not.toContain(scope.accountKey);
      expect(hasPCAutoProceed(pcScope("another"))).toBe(true);
      expect(hasPCAutoProceed(pcScope())).toBe(true);
      await fs.writeFile(marker, "corrupt");
      expect(hasPCAutoProceed(scope)).toBe(false);
      expect(clearPCAutoProceed()).toBe(true);
      rememberPCAutoProceed(scope);
      expect(await fs.readdir(mocks.userData)).toEqual([]);
      vi.stubEnv("WINEPREFIX", undefined);
      vi.stubEnv("STEAM_COMPAT_DATA_PATH", undefined);
      expect(pcScope(config.kakaoAccountId).key).toBeUndefined();
    });

    it("does not transfer the device setting to a different host with the same prefix path", async () => {
      const pc = await import("../game/pc-auto-proceed");
      pc.rememberPCAutoProceed(pc.pcScope()!);
      vi.resetModules();
      mocks.hostId = "2".repeat(32);
      const other = await import("../game/pc-auto-proceed");
      expect(other.hasPCAutoProceed(other.pcScope())).toBe(false);
    });

    it("can revoke a saved setting while the device ID is temporarily missing", async () => {
      const pc = await import("../game/pc-auto-proceed");
      pc.rememberPCAutoProceed(pc.pcScope()!);
      vi.resetModules();
      mocks.hostId = "";
      const offline = await import("../game/pc-auto-proceed");
      expect(offline.hasPCAutoProceed(offline.pcScope())).toBe(false);
      expect(offline.pcAutoProceedStatus(offline.pcScope())).toBe("unavailable");
      expect(offline.clearPCAutoProceed()).toBe(true);
      vi.resetModules();
      mocks.hostId = "1".repeat(32);
      const next = await import("../game/pc-auto-proceed");
      expect(next.hasPCAutoProceed(next.pcScope())).toBe(false);
    });

    it("uses the same profile across Proton paths, falling back to manual if no host ID is available", async () => {
      const pc = await import("../game/pc-auto-proceed");
      mocks.hostId = "0".repeat(32);
      mocks.runtimeId = "uninitialized";
      expect(pc.pcScope().key).toBeUndefined();
      mocks.runtimeId = "3".repeat(32) + "\n";
      vi.stubEnv("WINEPREFIX", "/profile/one/pfx/");
      pc.rememberPCAutoProceed(pc.pcScope()!);
      vi.stubEnv("WINEPREFIX", undefined);
      vi.stubEnv("STEAM_COMPAT_DATA_PATH", "/profile/one");
      expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(true);
      vi.stubEnv("STEAM_COMPAT_DATA_PATH", "/profile/two");
      expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
    });

    it("requires one device confirmation for a copied legacy account preference", async () => {
      const pc = await import("../game/pc-auto-proceed");
      const marker = path.join(mocks.userData, "kakao-pc-auto");
      const old = createHash("sha256").update(JSON.stringify(["/profile/one", "ExampleAccount"])).digest("hex");
      await fs.writeFile(marker, old);
      const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
      expect(pc.pcAutoProceedStatus(pc.pcScope())).toBe("unavailable");
      expect(await preparePCVerification(context, frame, page)).toBe(true);
      expect(mocks.dialog).toHaveBeenCalledOnce();
      expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
      expect(await fs.readFile(marker, "utf8")).toBe(old);
      pc.rememberPCAutoProceed(pc.pcScope());
      expect(pc.hasPCAutoProceed(pc.pcScope("DifferentAccount"))).toBe(true);
      expect(pc.clearPCAutoProceed()).toBe(true);
      vi.resetModules();
      const next = await import("../game/pc-auto-proceed");
      expect(next.hasPCAutoProceed(next.pcScope())).toBe(false);
    });

    it("keeps the old marker if replacing it fails and retries after restart", async () => {
      const { renameSync } = await import("node:fs");
      const pc = await import("../game/pc-auto-proceed");
      const marker = path.join(mocks.userData, "kakao-pc-auto");
      const old = pc.pcScope(config.kakaoAccountId)!.accountKey!;
      await fs.writeFile(marker, old);
      vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("busy"); });
      pc.rememberPCAutoProceed(pc.pcScope());
      expect(await fs.readFile(marker, "utf8")).toBe(old);
      expect(await fs.readdir(mocks.userData)).toEqual(["kakao-pc-auto"]);
      expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(false);
      vi.resetModules();
      const next = await import("../game/pc-auto-proceed");
      expect(next.hasPCAutoProceed(next.pcScope())).toBe(false);
      next.rememberPCAutoProceed(next.pcScope());
      expect(next.hasPCAutoProceed(next.pcScope())).toBe(true);
    });

    it("remembers the first trusted game launch after simple login even without an account cache", async () => {
      const pc = await import("../game/pc-auto-proceed");
      const { watchKakao, onKakaoClientStart } = await import("../game/poe1-navigation");
      const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const attempt = watchKakao("POE2");
      attempt.pcHomeKey = pc.pcScope("previous")?.accountKey;
      attempt.loginRequired(pc.invalidatePCRequests);
      expect(attempt.pcHomeKey).toBeUndefined();
      const ctx = { getConfig: () => ({ ...config, kakaoAccountId: undefined }), disableValidationMode: vi.fn() } as never;
      expect(await preparePCVerification(ctx, frame, page)).toBe(true);
      await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
      await launchKakaoGameDirect(ctx, "kakaogamesstarter://POE2|live|Game.exe|token|user",
        () => "https://pubsvc.kakaogames.com/gamestart/poe2.html", frame);
      onKakaoClientStart("POE2");
      expect(pc.hasPCAutoProceed(pc.pcScope())).toBe(true);
      const retry = watchKakao("POE1");
      retry.loginRequired(pc.invalidatePCRequests);
      const firstGame = { getConfig: () => ({ ...config, activeGame: "POE1" }) } as never;
      expect(await preparePCVerification(firstGame, frame, page)).toBe(true);
      expect(mocks.dialog).toHaveBeenCalledOnce();
    });

    it("keeps the device setting when a challenge makes one attempt manual", async () => {
      const pc = await import("../game/pc-auto-proceed");
      const { watchKakao } = await import("../game/poe1-navigation");
      const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
      pc.rememberPCAutoProceed(pc.pcScope()!);
      watchKakao("POE2").requireManualPC();
      mocks.dialog.mockResolvedValue({ response: 0 });
      expect(await preparePCVerification(context, frame, page)).toBe(false);
      watchKakao("POE2");
      expect(await preparePCVerification(context, frame, page)).toBe(true);
      expect(mocks.dialog).toHaveBeenCalledOnce();
      expect(pc.clearPCAutoProceed()).toBe(true);
      watchKakao("POE2");
      expect(await preparePCVerification(context, frame, page)).toBe(false);
      expect(mocks.dialog).toHaveBeenCalledTimes(2);
    });

    it("keeps the revoke button usable after a failed delete but does not auto-proceed", async () => {
      const { rmSync } = await import("node:fs");
      const { pcScope, pcAutoProceedStatus, hasPCAutoProceed, rememberPCAutoProceed, clearPCAutoProceed } =
        await import("../game/pc-auto-proceed");
      const scope = () => pcScope(config.kakaoAccountId)!;
      rememberPCAutoProceed(scope());
      vi.mocked(rmSync).mockImplementationOnce(() => { throw new Error("file busy"); });
      expect(clearPCAutoProceed()).toBe(false);
      expect(hasPCAutoProceed(scope())).toBe(false);
      expect(pcAutoProceedStatus(scope())).toBe("unavailable");
      expect(clearPCAutoProceed()).toBe(true);
      expect(pcAutoProceedStatus(scope())).toBe(false);
    });

    it("does not require Settings, a cached account, or homepage recognition on a new attempt", async () => {
      const { watchKakao } = await import("../game/poe1-navigation");
      const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
      const { pcScope, rememberPCAutoProceed } = await import("../game/pc-auto-proceed");
      const ctx = { getConfig: () => ({ ...config, kakaoAccountId: undefined }) } as never;
      const scope = pcScope(config.kakaoAccountId)!;
      rememberPCAutoProceed(scope);
      watchKakao("POE2").pcHomeKey = scope.accountKey;
      expect(await preparePCVerification(ctx, frame, page)).toBe(true);
      expect(mocks.dialog).not.toHaveBeenCalled();
      watchKakao("POE2");
      expect(await preparePCVerification(ctx, frame, page)).toBe(true);
      expect(mocks.dialog).not.toHaveBeenCalled();
      watchKakao("POE2").pcHomeKey = pcScope("other")!.accountKey;
      expect(await preparePCVerification(context, frame, page)).toBe(true);
      expect(mocks.dialog).toHaveBeenCalledOnce();
    });

    it.each(["revoke", "account", "manual", "login"])("rejects late PC consent after %s before clicking the site", async change => {
      const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
      const { clearPCAutoProceed, invalidatePCRequests } = await import("../game/pc-auto-proceed");
      const { watchKakao } = await import("../game/poe1-navigation");
      const attempt = watchKakao("POE2");
      const settings = { ...config };
      mocks.dialog.mockImplementationOnce(async () => {
        if (change === "revoke") clearPCAutoProceed();
        if (change === "account") settings.kakaoAccountId = "Changed";
        if (change === "manual") attempt.requireManualPC();
        if (change === "login") attempt.loginRequired(invalidatePCRequests);
        return { response: 1 };
      });
      expect(await preparePCVerification({ getConfig: () => settings } as never, frame, page)).toBe(false);
    });

    it.each(["revoke", "login", "account"])("invalidates a manual approval on %s even without a machine ID", async change => {
      mocks.hostId = "";
      const { watchKakao } = await import("../game/poe1-navigation");
      const { clearPCAutoProceed, invalidatePCRequests } = await import("../game/pc-auto-proceed");
      const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const attempt = watchKakao("POE2");
      const settings = { ...config };
      const ctx = { getConfig: () => settings } as never;
      expect(await preparePCVerification(ctx, frame, page)).toBe(true);
      if (change === "revoke") clearPCAutoProceed();
      if (change === "login") attempt.loginRequired(invalidatePCRequests);
      if (change === "account") settings.kakaoAccountId = "Another";
      mocks.dialog.mockResolvedValue({ response: 0 });
      await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it("does not issue another approval while the starter is being launched", async () => {
      const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const { ensureComputerHardwareId } = await import("../game/computer-hardware-id");
      let duplicate: boolean | undefined;
      vi.mocked(ensureComputerHardwareId).mockImplementationOnce(async () => {
        duplicate = await preparePCVerification(context, frame, page);
      });
      expect(await preparePCVerification(context, frame, page)).toBe(true);
      await launchKakaoGameDirect(context, "kakaogamesstarter://pcverifyV2|live", page, frame);
      expect(duplicate).toBe(false);
      expect(mocks.dialog).toHaveBeenCalledOnce();
      expect(mocks.spawn).toHaveBeenCalledOnce();
    });

    it("does not advertise or remember automatic verification for a game registration callback", async () => {
      const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const { currentKakaoAttempt } = await import("../game/poe1-navigation");
      await launchKakaoGameDirect(context, "kakaogamesstarter://pcregisterV2|live", page, frame);
      expect(mocks.dialog.mock.calls[0].at(-1).detail).not.toContain("자동으로 실행");
      expect(currentKakaoAttempt()?.pcCheck).toBeUndefined();
    });

    it("does not issue two simultaneous approvals for the same PC prompt", async () => {
      const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
      const { rememberPCAutoProceed, pcScope } = await import("../game/pc-auto-proceed");
      rememberPCAutoProceed(pcScope(config.kakaoAccountId)!);
      const answers = await Promise.all([preparePCVerification(context, frame, page), preparePCVerification(context, frame, page)]);
      expect(answers.filter(Boolean)).toHaveLength(1);
    });

    it("drops a one-time approval if an unidentified account enters a manual challenge", async () => {
      const { watchKakao } = await import("../game/poe1-navigation");
      const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const attempt = watchKakao("POE2");
      const ctx = { getConfig: () => ({ ...config, kakaoAccountId: undefined }) } as never;
      expect(await preparePCVerification(ctx, frame, page)).toBe(true);
      attempt.requireManualPC();
      mocks.dialog.mockResolvedValue({ response: 0 });
      await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcverifyV2|live", page, frame);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it.each(["register", "interrupted registration", "different frame", "revoked", "expired", "other account", "other prefix", "challenge"])(
      "does not silently reuse a saved confirmation for %s", async reason => {
        const { pcScope, rememberPCAutoProceed, clearPCAutoProceed } = await import("../game/pc-auto-proceed");
        const { watchKakao } = await import("../game/poe1-navigation");
        const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
        const attempt = watchKakao("POE2");
        const account = { ...config, activeGame: "POE2" };
        const ctx = { getConfig: () => account } as never;
        rememberPCAutoProceed(pcScope(account.kakaoAccountId)!);
        expect(await preparePCVerification(ctx, frame, page)).toBe(true);
        expect(mocks.dialog).not.toHaveBeenCalled();
        if (reason === "interrupted registration")
          await launchKakaoGameDirect(ctx, "kakaogamesstarter://pcregisterV2|live", () => "", frame);
        if (reason === "revoked") clearPCAutoProceed();
        if (reason === "other account") account.kakaoAccountId = "Another";
        if (reason === "other prefix") vi.stubEnv("WINEPREFIX", "/profile/two");
        if (reason === "challenge") attempt.requireManualPC();
        const now = vi.spyOn(performance, "now");
        if (reason === "expired") now.mockReturnValue(Number.MAX_SAFE_INTEGER);
        mocks.dialog.mockResolvedValue({ response: 0 });
        await launchKakaoGameDirect(ctx, "kakaogamesstarter://" + (reason === "register" ? "pcregisterV2" : "pcverifyV2") + "|live",
          page, reason === "different frame" ? {} : frame);
        now.mockRestore();
        expect(mocks.spawn).not.toHaveBeenCalled();
      },
    );
  });

  it.each(["unchanged", "game", "channel", "page", "binary"])(
    "binds PC approval to the verified context (%s)", async change => {
      const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const config = { activeGame: "POE2", serviceChannel: "Kakao Games" };
      let page = "https://security-center.kakaogames.com/verification";
      mocks.starterRead.mockResolvedValue(Buffer.from("fixture"));
      mocks.dialog.mockImplementationOnce(async () => {
        if (change === "game") config.activeGame = "POE1";
        if (change === "channel") config.serviceChannel = "GGG";
        if (change === "page") page += "/next";
        if (change === "binary") mocks.starterRead.mockResolvedValueOnce(Buffer.from("changed"));
        return { response: 1 };
      });
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      mocks.spawn.mockImplementation(() => {
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      await launchKakaoGameDirect({ getConfig: () => config } as never,
        "kakaogamesstarter://pcverifyV2%7Clive", () => page);
      expect(mocks.dialog).toHaveBeenCalledWith(expect.objectContaining({ type: "question" }));
      expect(mocks.spawn).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
    },
  );
  it.each(["same", "different frame", "register", "expired", "changed binary"])(
    "limits advance consent to one verified PC check (%s)", async change => {
      const { preparePCVerification, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const context = { getConfig: () => ({ activeGame: "POE2", serviceChannel: "Kakao Games" }) } as never;
      const page = () => "https://security-center.kakaogames.com/verification";
      const frame = {};
      mocks.starterRead.mockResolvedValue(Buffer.from("fixture"));
      mocks.dialog.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      mocks.spawn.mockImplementation(() => { queueMicrotask(() => child.emit("spawn")); return child; });
      expect(await preparePCVerification(context, frame, page)).toBe(true);
      expect(mocks.spawn).not.toHaveBeenCalled();
      if (change === "changed binary") mocks.starterRead.mockResolvedValueOnce(Buffer.from("changed"));
      const clock = vi.spyOn(performance, "now");
      if (change === "expired") clock.mockReturnValue(Number.MAX_SAFE_INTEGER);
      await launchKakaoGameDirect(context,
        "kakaogamesstarter://" + (change === "register" ? "pcregisterV2" : "pcverifyV2") + "%7Clive",
        page, change === "different frame" ? {} : frame);
      clock.mockRestore();
      expect(mocks.spawn).toHaveBeenCalledTimes(change === "same" ? 1 : 0);
      mocks.dialog.mockReset();
    },
  );
  it.each(["POE1", "POE2"] as const)("closes the native PC prompt only for the matching %s client", async game => {
    const { watchKakao, onKakaoClientStart } = await import("../game/poe1-navigation");
    const { preparePCVerification } = await import("../game/KakaoDirectLaunch");
    const attempt = watchKakao(game);
    const context = { getConfig: () => ({ activeGame: game, serviceChannel: "Kakao Games" }) } as never;
    const page = () => "https://security-center.kakaogames.com/verification";
    mocks.starterRead.mockResolvedValue(Buffer.from("fixture"));
    const closed = vi.fn();
    mocks.dialog.mockImplementationOnce(({ signal }: { signal: AbortSignal }) =>
      new Promise(resolve => signal.addEventListener("abort", () => {
        closed();
        // A late positive response must never grant consent.
        resolve({ response: 1 });
      }, { once: true })));
    const pending = preparePCVerification(context, {}, page);
    await vi.waitFor(() => expect(mocks.dialog).toHaveBeenCalledOnce());
    expect(await preparePCVerification(context, {}, page)).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledOnce();
    onKakaoClientStart(game === "POE1" ? "POE2" : "POE1");
    expect(closed).not.toHaveBeenCalled();
    attempt.consume(true);
    expect(closed).not.toHaveBeenCalled();
    onKakaoClientStart(game);
    onKakaoClientStart(game);
    expect(closed).toHaveBeenCalledOnce();
    expect(await pending).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("releases PC dialog ownership on dismissal and cancels stale attempts", async () => {
    const { watchKakao } = await import("../game/poe1-navigation");
    const attempt = watchKakao("POE2");
    expect(await attempt.withPCDialog(async () => "dismissed")).toBe("dismissed");
    const pending = attempt.withPCDialog(signal => new Promise(resolve =>
      signal.addEventListener("abort", () => resolve("stale"), { once: true })));
    const next = watchKakao("POE2");
    expect(await pending).toBeUndefined();
    expect(await next.withPCDialog(async () => "fresh")).toBe("fresh");
  });

  it("restricts official PC requests to the secure Kakao origin and protocol", async () => {
    const { trustedPCRequest } = await import("../game/KakaoDirectLaunch");
    const page = "https://security-center.kakaogames.com/pc";
    const url = "kakaogamesstarter://pcverifyV2%7Clive";
    expect(trustedPCRequest(page, url)).toBe(true);
    expect(trustedPCRequest(page, "kakaogamesstarter://pcregisterV2|test")).toBe(true);
    expect(trustedPCRequest(page.replace(".com", ".com.example.org"), url)).toBe(false);
    expect(trustedPCRequest("blob:" + page, url)).toBe(false);
    expect(trustedPCRequest(page, url + "%00")).toBe(false);
    expect(trustedPCRequest(page, url.replace("pcverifyV2", "poe2"))).toBe(false);
  });
  const forbidden =
    /Cedar|Lake94|Mint82|Orchid77|starter:|--kakao|[0-9a-f]{64}/i;
  async function click(game: "POE1" | "POE2" = "POE2", dir = "C:\\Game") {
    const { beginLauncherHistory, collectReport } =
      await import("../game/bug-report");
    const { watchKakao, onKakaoClientStart } =
      await import("../game/poe1-navigation");
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const attempt = watchKakao(game);
    beginLauncherHistory(game, "Kakao", attempt.preparation);
    const context = {
      getConfig: () => ({ activeGame: game }),
      disableValidationMode: vi.fn(),
    } as never;
    const report = (channel = "Kakao") =>
      collectReport(
        "test",
        { activeGame: game, serviceChannel: channel },
        dir,
        [],
      );
    const launch = (data = "Lake94|Mint82", code: string = game) =>
      launchKakaoGameDirect(
        context,
        "kakaogamesstarter://" + code + "%7Clive%7CCedar.exe%7C" + data,
      );
    return { attempt, launch, report, onKakaoClientStart };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["POE1", "POE2"] as const)("separates designated PC callbacks from %s launches", async game => {
    const { launch, attempt, report } = await click(game);
    const { isKakaoStarterUrl, launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const url = "DaumGameStarter://pc%76erifyV2%7Clive%7CCedar.exe%7CLake94%7CMint82";
    expect(isKakaoStarterUrl(url)).toBe(true);
    const ctx = { getConfig: () => ({ activeGame: game }) };
    expect(await launchKakaoGameDirect(ctx as never, url)).toBe(false);
    expect(await launch(undefined, "pcverifyV2")).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledTimes(1);
    expect(await launch(undefined, "PCREGISTERv2")).toBe(false);
    expect(await launch(undefined, "PCREGISTERv2")).toBe(false);
    expect(await launch(undefined, "unknown")).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(attempt.navigating()).toBe(true);
    const preview = await report();
    expect(preview).toContain("지정 PC");
    expect(preview + JSON.stringify(mocks.dialog.mock.calls)).not.toMatch(forbidden);
    expect(await launch()).toBe(true);
    expect(await launch(undefined, "pcverifyV2")).toBe(false);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it("allows a later PC retry without launching twice or polling", async () => {
    const { launch } = await click();
    vi.useFakeTimers();
    await Promise.all([launch(undefined, "pcverifyV2"), launch(undefined, "pcverifyV2")]);
    expect(mocks.dialog).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1600);
    await launch(undefined, "pcverifyV2");
    expect(mocks.dialog).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["error", "verifyError"])("does not start setup when path verification returns %s", async key => {
    const { runGameSetupInstaller } = await import("../game/GameSetupInstaller");
    const { launch, attempt } = await click();
    mocks.resolution.mockResolvedValueOnce({
      path: null, [key]: "EACCES C:\\Users\\Orchid77\\Games", diagnostics: [],
    });
    await expect(launch()).resolves.toBe(false);
    expect(runGameSetupInstaller).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fsr).not.toHaveBeenCalled();
    expect(attempt.preparation.summary()).toContain("EACCES");
    expect(attempt.preparation.summary() + JSON.stringify(mocks.dialog.mock.calls)).not.toMatch(forbidden);
  });

  it("continues to offer official setup for an actual new installation", async () => {
    const { runGameSetupInstaller } = await import("../game/GameSetupInstaller");
    const { launch } = await click("POE1");
    mocks.installPath.mockResolvedValueOnce("");
    vi.mocked(runGameSetupInstaller).mockResolvedValueOnce({ ok: true });
    await expect(launch()).resolves.toBe(true);
    expect(runGameSetupInstaller).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE1");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["POE1", "POE2"] as const)("retries the %s installer only after a user choice", async (game) => {
    const { runGameSetupInstaller } = await import("../game/GameSetupInstaller");
    const { launch } = await click(game);
    mocks.installPath.mockResolvedValue("");
    const error = "설치 다운로드 실패 · 인터넷 연결을 확인해 주세요 (ENOTFOUND).";
    vi.mocked(runGameSetupInstaller)
      .mockResolvedValueOnce({ ok: false, error })
      .mockResolvedValueOnce({ ok: true });
    mocks.dialog.mockResolvedValueOnce({ response: 0 });
    await expect(launch()).resolves.toBe(true);
    expect(mocks.dialog).toHaveBeenNthCalledWith(1, expect.objectContaining({
      detail: error, buttons: ["설치 재시도", "취소"], cancelId: 1,
    }));
    expect(vi.mocked(runGameSetupInstaller).mock.calls).toEqual([
      ["Kakao Games", game], ["Kakao Games", game],
    ]);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["cancel", "close", "new attempt", "installed", "unreadable"])(
    "does not launch or retry after setup failure on %s", async (action) => {
      const { runGameSetupInstaller } = await import("../game/GameSetupInstaller");
      const { watchKakao } = await import("../game/poe1-navigation");
      const { launch } = await click();
      mocks.installPath.mockResolvedValueOnce("");
      vi.mocked(runGameSetupInstaller).mockResolvedValueOnce({
        ok: false, error: "설치 파일 저장 실패",
      });
      mocks.dialog.mockImplementationOnce(async () => {
        if (action === "close") throw new Error("dialog destroyed");
        if (action === "new attempt") watchKakao("POE1");
        if (action === "unreadable")
          mocks.resolution.mockResolvedValueOnce({ path: null, verifyError: "EACCES" });
        return { response: action === "cancel" ? 1 : 0 };
      });
      await expect(launch()).resolves.toBe(false);
      expect(runGameSetupInstaller).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
      expect(mocks.resolution).toHaveBeenCalledTimes(
        action === "installed" || action === "unreadable" ? 2 : 1,
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["POE1", "PathOfExile_x64_KG.exe"],
    ["POE2", "PathOfExile_KG.exe"],
  ] as const)("skips a zero-byte preferred client for %s", async (game, name) => {
    const { launch } = await click(game);
    mocks.stat.mockReturnValueOnce({ isFile: () => true, size: 0 });
    await expect(launch()).resolves.toBe(true);
    expect(mocks.spawn.mock.calls[0][0]).toBe("C:\\Game\\" + name);
  });

  it("rejects a directory named like a game client before applying graphics", async () => {
    const { launch } = await click();
    mocks.stat.mockReturnValue({ isFile: () => false, size: 512 });
    await expect(launch()).resolves.toBe(false);
    expect(mocks.fsr).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["poe", "poe1", "p%6Fe", "unknown"])("ignores malformed data from other %s callbacks", async code => {
    vi.useFakeTimers();
    const { attempt, launch } = await click();
    expect(await launch("Lake94%ZZ|Mint82", code)).toBe(false);
    await vi.advanceTimersByTimeAsync(11000);
    expect(attempt.navigating()).toBe(true);
    expect(attempt.preparation.summary()).not.toContain("Invalid starter URL encoding");
    expect(await launch()).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("releases the launch lock if malformed POE2 callbacks never recover", async () => {
    vi.useFakeTimers();
    const { eventBus } = await import("../events/EventBus");
    const { attempt, launch } = await click();
    await launch("Lake94|");
    await vi.advanceTimersByTimeAsync(9000);
    await launch("Lake94|");
    expect(attempt.navigating()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempt.current()).toBe(false);
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({ gameId: "POE2", status: "error" }),
    );
    expect(attempt.preparation.summary()).not.toMatch(forbidden);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records a fast helper exit without scheduling client log scans", async () => {
    vi.useFakeTimers();
    const flow = await click();
    expect(await flow.launch()).toBe(true);
    const child = mocks.spawn.mock.results[0].value as EventEmitter;
    const before = vi.getTimerCount();
    mocks.exists.mockClear();
    child.emit("exit", 4, null);
    expect(mocks.exists).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(before);
    expect(await flow.report()).toContain("도우미 종료 코드 4");
  });

  it("reports only local timings and the first matching game event, without polling or network calls", async () => {
    const net = vi.fn();
    vi.stubGlobal("fetch", net);
    vi.useFakeTimers({
      toFake: ["performance", "Date", "setInterval", "setTimeout"],
    });
    vi.setSystemTime(new Date("2026-12-17T14:20:31.000Z"));
    const flow = await click();
    vi.advanceTimersByTime(100);
    flow.attempt.preparation.pageHandled("LauncherCheckHandler");
    vi.advanceTimersByTime(200);
    mocks.storage.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(600);
    });
    mocks.fsr.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(800);
    });
    mocks.prepare.mockResolvedValueOnce({
      env: {},
      helper: "/test/helper",
      workingDirectory: "/test/dir",
    });
    expect(await flow.launch()).toBe(true);
    expect(await flow.launch()).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    flow.onKakaoClientStart("POE1");
    expect(await flow.report()).toContain("게임 감지 미확인");
    vi.advanceTimersByTime(900);
    flow.onKakaoClientStart("POE2");
    vi.advanceTimersByTime(3200);
    flow.onKakaoClientStart("POE2");
    const report = await flow.report();
    for (const phrase of [
      "[카카오 인증 정보 전달] 2026-12-17 23:20:31.300 KST 수신",
      "서버 발급 시각 및 유효성 미확인",
      "클릭→수신 300ms",
      "실행 확인 페이지→수신 200ms",
      "수신→실행 파일 호출 1400ms",
      "도우미(start.exe) 시작 0ms",
      "호출→첫 게임 프로세스 감지 900ms",
      "추가 호출 무시 1회",
      "가장 긴 준비 단계 OptiScaler·FSR 설정 800ms",
      "비교 기록 없음",
    ])
      expect(report).toContain(phrase);
    expect(report + JSON.stringify(flow.attempt)).not.toMatch(forbidden);
    expect(report.length).toBeLessThanOrEqual(4096);
    expect(vi.getTimerCount()).toBe(0);
    expect(net).not.toHaveBeenCalled();
  });

  it("distinguishes one starter handoff from nine in-game disconnects in a real log file", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(new Date("2026-12-17T14:20:58.220Z"));
    const dir = await fs.mkdtemp(path.join(tmpdir(), "poe-handoff-"));
    try {
      await fs.mkdir(path.join(dir, "logs"));
      const file = path.join(dir, "logs", "KakaoClient.txt");
      const row = (tick: number, text: string) =>
        "2026/12/17 23:23:07 " +
        tick +
        " abcd [INFO Client 123] " +
        text +
        "\n";
      await fs.writeFile(file, row(200, "Abnormal disconnect: Invalid token"));
      mocks.installPath.mockResolvedValueOnce(dir);
      const flow = await click("POE2", dir);
      expect(await flow.launch()).toBe(true);
      const { observeClient } = await import("../game/report-session");
      vi.advanceTimersByTime(2100);
      flow.onKakaoClientStart("POE2");
      observeClient("POE2", "Kakao", 123, true);
      const spam = Array.from(
        { length: 9 },
        (_, i) =>
          row(
            1000 * (i + 1),
            "Connected to seo.login.pathofexile2.com in 6ms.",
          ) +
          row(
            1000 * (i + 1) + 147,
            "Abnormal disconnect: 서버 접속이 예기치 못하게 해제되었습니다. --kakao Lake94 Mint82",
          ),
      ).join("");
      await fs.appendFile(file, spam + row(20000, "Closing game gracefully"));
      vi.advanceTimersByTime(135200);
      observeClient("POE2", "Kakao", 123, false);
      vi.advanceTimersByTime(68000);
      const result = await flow.report();
      expect(result).toContain("감지 유지 135.2초");
      expect(result).toContain("필수 항목 확인 1회");
      expect(result).toContain("로그인 서버 연결 9회");
      expect(result).toContain("비정상 접속 해제 9회");
      expect(result).toContain("로그인 서버 연결부터 147ms");
      expect(result).toContain("인스턴스 정보 수신 전 해제 9회 · 연결 후 147ms");
      expect(result.match(/서버 접속이 예기치 못하게 해제되었습니다/g)).toHaveLength(1);
      expect(result).toContain(
        "서버 접속이 예기치 못하게 해제되었습니다. […] (9회)",
      );
      expect(result).toContain("정상 종료 절차 확인");
      expect(result).not.toMatch(
        /Invalid token|토큰 만료|로그인 성공|seo\.login/,
      );
      expect(result).not.toMatch(forbidden);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("compares just the previous successful handoff per game and leaves GGG separate", async () => {
    const first = await click();
    expect(await first.launch()).toBe(true);
    const other = await click("POE1");
    expect(await other.launch()).toBe(true);
    expect(await other.report()).toContain("비교 기록 없음");
    expect(await first.report()).toContain("비교 기록 없음");
    const again = await click();
    expect(await again.launch("Lake94%7CMint82")).toBe(true);
    expect(await again.report()).toContain(
      "직전 전달 토큰과 비교(같은 런처·게임) 동일",
    );
    expect(await again.report("GGG")).not.toContain("카카오 인증 정보 전달");
    const next = await click();
    expect(await next.launch("Orchid77|Mint82")).toBe(true);
    const result = await next.report();
    expect(result).toContain("직전 전달 토큰과 비교(같은 런처·게임) 다름");
    expect(result).not.toMatch(forbidden);
    expect(await other.report()).toContain("비교 기록 없음");
  });

  it.each([
    ["Lake94%ZZ|Mint82", "인코딩 오류"],
    ["|Mint82", "토큰 누락"],
    ["Lake94|", "사용자 코드 누락"],
    ["|", "두 항목 누락"],
  ])(
    "distinguishes missing fields and recovery for %s",
    async (data, reason) => {
      const flow = await click();
      expect(await flow.launch("Lake94|Mint82", "POE1")).toBe(false);
      expect(await flow.report()).toContain("수신 미확인");
      expect(await flow.launch(data)).toBe(false);
      const report = await flow.report();
      expect(report).toContain(reason + " · 실행 요청 없음");
      expect(report).not.toMatch(forbidden);
      expect(await flow.launch()).toBe(true);
      expect(await flow.report()).toContain("앞선 수신 오류 · " + reason);
    },
  );

  it("separates receipt, a local failure and a failed spawn, never keeping rejected credentials", async () => {
    const blocked = await click();
    mocks.storage.mockRejectedValueOnce(
      new Error("ENOSPC C:\\Users\\Orchid77"),
    );
    expect(await blocked.launch()).toBe(false);
    const report = await blocked.report();
    expect(report).toContain("KST 수신");
    expect(report).toContain("실행 요청 없음");
    expect(report).toContain("ENOSPC");
    const flow = await click();
    const err = Object.assign(new Error("Orchid77 --kakao Lake94 Mint82"), {
      code: "EACCES",
      spawnargs: ["--kakao", "Lake94", "Mint82"],
    });
    mocks.spawn.mockImplementationOnce(() => {
      throw err;
    });
    expect(await flow.launch()).toBe(false);
    const failed = await flow.report();
    expect(failed).toContain("게임 실행 파일 시작 실패");
    expect(failed).toContain("접근 거부 · EACCES");
    const retry = await click();
    expect(await retry.launch()).toBe(true);
    mocks.spawn.mock.results.at(-1)!.value.emit("error", err);
    const { logger } = await import("../utils/logger");
    const errors = JSON.stringify(vi.mocked(logger.error).mock.calls);
    const dialogs = JSON.stringify(mocks.dialog.mock.calls);
    expect(
      report + failed + errors + JSON.stringify(flow.attempt) + dialogs,
    ).not.toMatch(forbidden);
    expect(await retry.report()).toContain("비교 기록 없음");
  });
});

describe("Kakao direct launch preparation lifecycle", () => {
  it("limits web diagnostics to the current game and excludes background validation", async () => {
    const { kakaoWebPreparation } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const active = kakaoWebPreparation();
    expect(active).toBeDefined();
    expect(kakaoWebPreparation("GAME_START_POE2", "POE2")).toBe(active);
    expect(kakaoWebPreparation(undefined, "POE2")).toBe(active);
    expect(kakaoWebPreparation("GAME_START_POE1", "POE2")).toBeUndefined();
    expect(kakaoWebPreparation("GAME_START_POE2", "POE1")).toBeUndefined();
    expect(kakaoWebPreparation("ACCOUNT_VALIDATION", "POE2")).toBeUndefined();
    expect(kakaoWebPreparation("ACCOUNT_MANUAL_LOGIN", "POE2")).toBeUndefined();
    const next = watchKakao("POE2");
    expect(kakaoWebPreparation()).not.toBe(active);
    next.pending = true;
    expect(kakaoWebPreparation()).toBeUndefined();
    next.consume(true);
    next.pending = false;
    expect(kakaoWebPreparation()).toBeUndefined();
  });

  it.each([
    ["POE2", "mako", false, true],
    ["POE2", "mako", true, true],
    ["POE2", "lsfg", false, false],
    ["POE2", "off", false, false],
    ["POE1", "mako", false, true],
    ["POE1", "mako", true, true],
    ["POE1", "lsfg", false, false],
    ["POE1", "off", false, false],
  ] as const)("prepares the renderer for %s / %s / FSR %s", async (game, mode, fsr, mako) => {
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao(game);
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const ctx = {
      getConfig: () => ({ activeGame: game, fsrLiteEnabled: fsr, frameGenerationMode: mode, poe1QuietSoundEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://" + game + "|live|a.exe|test|user");
    if (game === "POE1") {
      expect(mocks.fsr).not.toHaveBeenCalled();
      if (mako) {
        expect(mocks.mako).toHaveBeenCalledExactlyOnceWith("POE1");
        expect(mocks.sound).toHaveBeenCalledBefore(mocks.mako);
        expect(mocks.mako).toHaveBeenCalledBefore(mocks.prepare);
      } else expect(mocks.mako).not.toHaveBeenCalled();
    } else {
      expect(mocks.mako).not.toHaveBeenCalled();
      expect(mocks.fsr).toHaveBeenCalledExactlyOnceWith("C:\\Game", fsr, "normal", mako);
      expect(mocks.fsr).toHaveBeenCalledBefore(mocks.prepare);
    }
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it.each([
    ["POE1", "poe", true],
    ["POE1", "POE", true],
    ["POE1", "poe1", true],
    ["POE1", "poe2", false],
    ["POE2", "poe2", true],
    ["POE2", "poe", false],
    ["POE2", "poe1", false],
  ] as const)("handles a %s start with Kakao game code %s", async (game, code, launches) => {
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao(game);
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const ctx = { getConfig: () => ({ activeGame: game }), disableValidationMode: vi.fn() };
    expect(await launchKakaoGameDirect(
      ctx as never, "kakaogamesstarter://" + code + "|live|a.exe|test|user",
    )).toBe(launches);
    expect(mocks.spawn).toHaveBeenCalledTimes(launches ? 1 : 0);
  });

  it("warns without logging ignored payloads and keeps the POE1 launch available", async () => {
    const { watchKakao } = await import("../game/poe1-navigation");
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { logger } = await import("../utils/logger");
    const ctx = { getConfig: () => ({ activeGame: "POE1", serviceChannel: "Kakao Games" }), disableValidationMode: vi.fn() };
    const attempt = watchKakao("POE1");
    const launch = (code: string) => launchKakaoGameDirect(ctx as never,
      "kakaogamesstarter://" + code + "|live|a.exe|private-token|private-user");
    expect(await launch("poe2")).toBe(false);
    expect(await launch("unrecognized-private-code")).toBe(false);
    expect(attempt.navigating()).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toMatch(/private|kakaogamesstarter/i);
    expect(await launch("poe")).toBe(true);
    await launch("poe1");
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("does not start POE1 with MAKO if switching to DirectX 12 failed", async () => {
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao("POE1");
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    mocks.mako.mockRejectedValueOnce(new Error("INI write failed"));
    const ctx = {
      getConfig: () => ({ activeGame: "POE1", frameGenerationMode: "mako" }),
      disableValidationMode: vi.fn(),
    };
    expect(await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://poe1|live|a.exe|test|user")).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["POE1", "POE2"] as const)(
    "passes the file cache option after the unchanged %s credentials",
    async (game) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      watchKakao(game);
      const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      mocks.cache.mockResolvedValueOnce(["--no-lmdb"]);
      const env = { POE_PROTON_PATH: "/test/proton" };
      mocks.prepare.mockResolvedValueOnce({ env, helper: "/test/helper", workingDirectory: "/test/dir" });
      const ctx = { getConfig: () => ({ activeGame: game }), disableValidationMode: vi.fn() };
      await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://" + game + "|live|a.exe|test|user");
      expect(mocks.cache).toHaveBeenCalledExactlyOnceWith(game, env, "C:\\Game", "Kakao");
      expect(mocks.spawn.mock.calls[0][1].slice(-4)).toEqual(["--kakao", "test", "user", "--no-lmdb"]);
    },
  );
  it.each(["POE1", "POE2"])(
    "blocks %s before FSR or launch on storage failure",
    async (game) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      const attempt = watchKakao(game as "POE1" | "POE2");
      mocks.storage.mockRejectedValueOnce(new Error("ENOSPC"));
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const context = {
        getConfig: () => ({ activeGame: game }),
        disableValidationMode: vi.fn(),
      };
      expect(
        await launchKakaoGameDirect(
          context as never,
          "kakaogamesstarter://" + game + "|live|a.exe|test|user",
        ),
      ).toBe(false);
      expect(mocks.dialog).toHaveBeenCalledWith(
        expect.objectContaining({ detail: expect.stringContaining("ENOSPC") }),
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.fsr).not.toHaveBeenCalled();
      const summary = attempt.preparation.summary();
      expect(summary).toContain("패치 저장소 검사");
      expect(summary).toContain("실패");
      expect(summary).toContain("ENOSPC");
    },
  );
  it.each([
    ["POE1", true, false],
    ["POE2", false, false],
    ["POE2", true, true],
  ] as const)(
    "checks patch only for active POE2 FSR %s %s",
    async (game, enabled, expected) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      watchKakao(game as "POE1" | "POE2");
      mocks.isolation.mockResolvedValue(true);
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const ctx = {
        getConfig: () => ({ activeGame: game, fsrLiteEnabled: enabled }),
        disableValidationMode: vi.fn(),
      };
      await launchKakaoGameDirect(
        ctx as never,
        "kakaogamesstarter://" + game + "|live|a.exe|test|user",
      );
      expect(mocks.isolation).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(mocks.prepare).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expected,
      );
      mocks.isolation.mockResolvedValue(false);
    },
  );
  it.each([
    ["Lake94%ZZ|Mint82", "Invalid starter URL encoding"],
    ["Lake94|", "카카오 실행 인증 정보 누락"],
    ["%20|Mint82", "카카오 실행 인증 정보 누락"],
    ["Lake94|Mint%0082", "카카오 실행 인증 정보 누락"],
  ])(
    "keeps an invalid starter callback recoverable (%s)",
    async (data, reason) => {
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const { currentKakaoAttempt } = await import("../game/poe1-navigation");
      const context = {
        getConfig: () => ({ activeGame: "POE2" }),
        disableValidationMode: vi.fn(),
      } as never;
      const prefix = "kakaogamesstarter://poe2|live|Cedar.exe|";
      expect(await launchKakaoGameDirect(context, prefix + data)).toBe(false);
      const summary = currentKakaoAttempt()?.preparation.summary();
      expect(summary).toContain(reason);
      expect(summary).not.toMatch(/실패|kakaogamesstarter|Cedar|Lake94|Mint82/);
      expect(mocks.installPath).not.toHaveBeenCalled();
      expect(await launchKakaoGameDirect(context, prefix + "test|user")).toBe(
        true,
      );
      expect(currentKakaoAttempt()?.preparation.summary()).toBe("");
      expect(mocks.spawn).toHaveBeenCalledOnce();
    },
  );
  it("reports a rejected install path lookup without exposing the path or starter data", async () => {
    const { launchKakaoGameDirect, isKakaoGameLaunchPending } =
      await import("../game/KakaoDirectLaunch");
    const { currentKakaoAttempt } = await import("../game/poe1-navigation");
    const attempt = currentKakaoAttempt()!;
    const { eventBus } = await import("../events/EventBus");
    const { updateGameStatusCache } = await import("../state/GameStatusStore");
    updateGameStatusCache({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "processing",
    });
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    };
    const error = Object.assign(
      new Error("Cannot read C:\\Users\\Orchid77\\Games"),
      {
        code: "EACCES",
      },
    );
    mocks.installPath.mockImplementationOnce(async () => {
      expect(context.disableValidationMode).toHaveBeenCalledOnce();
      throw error;
    });
    mocks.dialog.mockRejectedValueOnce(new Error("window gone"));
    const url = "kakaogamesstarter://poe2|live|Cedar.exe|Lake94|Mint82";
    await expect(launchKakaoGameDirect(context as never, url)).resolves.toBe(
      false,
    );
    expect(isKakaoGameLaunchPending()).toBe(false);
    expect(attempt.current()).toBe(false);
    expect(eventBus.emit).toHaveBeenCalledWith(expect.anything(), context, {
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "idle",
    });
    expect(mocks.dialog).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "EACCES" }),
    );
    expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
    expect(mocks.installPath).toHaveBeenCalledOnce();
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();

    const summary = attempt.preparation.summary();
    expect(summary).toContain("설치 경로 조회");
    expect(summary).toContain("실패");
    expect(summary).toContain("EACCES");
    const { logger } = await import("../utils/logger");
    expect(
      summary +
        JSON.stringify([
          mocks.dialog.mock.calls,
          vi.mocked(logger.error).mock.calls,
        ]),
    ).not.toMatch(/Orchid77|kakaogamesstarter|Cedar|Lake94|Mint82/);
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao("POE2");
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it.each(["POE1", "POE2"] as const)(
    "recovers from rejected %s local preparation only on a fresh click",
    async (game) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const context = {
        getConfig: () => ({ activeGame: game, poe1QuietSoundEnabled: true }),
        disableValidationMode: vi.fn(),
      };
      const attempt = watchKakao(game);
      const step = game === "POE1" ? mocks.sound : mocks.cache;
      step.mockRejectedValueOnce(
        Object.assign(new Error("Orchid77 --kakao Lake94 Mint82"), {
          code: "EIO",
        }),
      );
      const launch = () =>
        launchKakaoGameDirect(
          context as never,
          "daumgamestarter://" + game + "|live|Cedar.exe|Lake94|Mint82",
        );
      expect(await launch()).toBe(false);
      expect(attempt.pending).toBe(false);
      expect(attempt.current()).toBe(false);
      expect(attempt.preparation.summary()).toContain(
        game === "POE1" ? "사운드 설정" : "그래픽 캐시 확인",
      );
      expect(attempt.preparation.summary()).toContain("EIO");
      expect(JSON.stringify(mocks.dialog.mock.calls)).not.toMatch(
        /Orchid77|Lake94|Mint82/,
      );
      expect(await launch()).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
      watchKakao(game);
      expect(await launch()).toBe(true);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    },
  );

  it.each(["Cedar.exe", "..\\Cedar.exe", "POE2_Launcher.exe"])(
    "does not pass credentials to %s when both clients are absent",
    async (hint) => {
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const context = {
        getConfig: () => ({ activeGame: "POE2" }),
        disableValidationMode: vi.fn(),
      };
      mocks.exists.mockImplementation((file) => !file.endsWith("_KG.exe"));
      const url = "kakaogamesstarter://poe2|live|" + hint + "|Lake94|Mint82";
      expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
      expect(context.disableValidationMode).toHaveBeenCalledOnce();
      expect(mocks.exists.mock.calls.flat()).toEqual([
        "C:\\Game\\PathOfExile_x64_KG.exe",
        "C:\\Game\\PathOfExile_KG.exe",
      ]);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.fsr).not.toHaveBeenCalled();
      expect(JSON.stringify(mocks.dialog.mock.calls)).not.toMatch(
        /Cedar|Lake94|Mint82/,
      );
    },
  );

  it("still starts the known POE2 client when x64 is missing", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    };
    mocks.exists.mockImplementation((file) => !file.endsWith("_x64_KG.exe"));
    const url = "kakaogamesstarter://poe2|live|Cedar.exe|Lake94|Mint82";
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(mocks.spawn.mock.calls[0][0]).toBe("C:\\Game\\PathOfExile_KG.exe");
  });

  it("never launches after a cancelled lookup or with a partial helper command", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { currentKakaoAttempt, watchKakao } =
      await import("../game/poe1-navigation");
    const { runGameSetupInstaller } =
      await import("../game/GameSetupInstaller");
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    };
    const payload = "poe2|live|Cedar.exe|Lake94|Mint82";
    const launch = (scheme = "kakaogamesstarter://") =>
      launchKakaoGameDirect(context as never, scheme + payload);
    expect(await launch("https://")).toBe(false);
    expect(mocks.installPath).not.toHaveBeenCalled();
    mocks.installPath.mockImplementationOnce(async () => {
      currentKakaoAttempt()!.cancel();
      return "";
    });
    expect(await launch()).toBe(false);
    expect(runGameSetupInstaller).not.toHaveBeenCalled();
    const attempt = watchKakao("POE2");
    mocks.prepare.mockResolvedValueOnce({ env: {}, helper: "/test/helper" });
    expect(await launch()).toBe(false);
    expect(attempt.preparation.summary()).toContain("작업 폴더");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    "cancel",
    "replace",
    "game",
    "service",
    "graphics",
    "fsr",
    "busy",
    "running",
  ])(
    "rechecks ownership after async cache preparation (%s)",
    async (change) => {
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const { currentKakaoAttempt, watchKakao } =
        await import("../game/poe1-navigation");
      const { eventBus } = await import("../events/EventBus");
      const { updateGameStatusCache } =
        await import("../state/GameStatusStore");
      const target = { gameId: "POE2", serviceId: "Kakao Games" } as const;
      updateGameStatusCache({ ...target, status: "processing" });
      const config = {
        activeGame: "POE2",
        serviceChannel: "Kakao Games",
        frameGenerationMode: "mako",
        fsrLiteEnabled: true,
      };
      const context = {
        getConfig: () => config,
        disableValidationMode: vi.fn(),
      };
      const attempt = currentKakaoAttempt()!;
      mocks.cache.mockImplementationOnce(async () => {
        if (change === "cancel") attempt.cancel();
        if (change === "replace") watchKakao("POE2");
        if (change === "game") config.activeGame = "POE1";
        if (change === "service") config.serviceChannel = "GGG";
        if (change === "graphics") config.frameGenerationMode = "off";
        if (change === "fsr") config.fsrLiteEnabled = false;
        if (change === "busy") mocks.fsrChanging = true;
        if (change === "running")
          updateGameStatusCache({ ...target, status: "running" });
        return [];
      });
      const url = "kakaogamesstarter://poe2|live|Cedar.exe|Lake94|Mint82";
      expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
      expect(mocks.cache).toHaveBeenCalledOnce();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(attempt.pending).toBe(false);
      if (change === "replace")
        expect(currentKakaoAttempt()?.navigating()).toBe(true);
      if (change === "replace" || change === "cancel" || change === "running")
        expect(eventBus.emit).not.toHaveBeenCalled();
      else
        expect(eventBus.emit).toHaveBeenCalledWith(expect.anything(), context, {
          ...target,
          status: "idle",
        });
    },
  );
  it.each(["spawn", "error"] as const)(
    "does not disturb a replacement login if the previous child reports %s late",
    async (result) => {
      const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      const { currentKakaoAttempt, watchKakao } = await import("../game/poe1-navigation");
      const context = {
        getConfig: () => ({ activeGame: "POE2" }),
        disableValidationMode: vi.fn(),
      };
      mocks.spawn.mockImplementationOnce(() => {
        const child = new EventEmitter();
        queueMicrotask(() => {
          watchKakao("POE1");
          child.emit(result, new Error("late child notification"));
        });
        return child;
      });
      const url = "kakaogamesstarter://poe2|live|a.exe|test|user";
      await launchKakaoGameDirect(context as never, url);
      expect(currentKakaoAttempt()?.navigating()).toBe(true);
      expect(context.disableValidationMode).toHaveBeenCalledOnce();
      expect(mocks.dialog).not.toHaveBeenCalled();
    },
  );

  it("skips stale frame-generation and cache setup after a game switch during FSR", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const config = { activeGame: "POE2", fsrLiteEnabled: true };
    const context = { getConfig: () => config, disableValidationMode: vi.fn() };
    mocks.fsr.mockImplementationOnce(async () => { config.activeGame = "POE1"; });
    const url = "kakaogamesstarter://poe2|live|a.exe|test|user";
    expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
    expect(mocks.isolation).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.cache).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("allows immediate retry after process creation fails", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const context = {
      getConfig: () => ({ activeGame: "POE1" }),
      disableValidationMode: vi.fn(),
    };
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    const { watchKakao } = await import("../game/poe1-navigation");
    const first = watchKakao("POE1");
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() =>
        child.emit(
          "error",
          Object.assign(new Error("Cannot spawn for Orchid77"), {
            code: "EACCES",
          }),
        ),
      );
      return child;
    });
    expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
    const summary = first.preparation.summary();
    expect(summary).toContain("게임 프로세스 시작");
    expect(summary).toContain("실패");
    expect(summary).toContain("EACCES");
    expect(summary).not.toContain("Orchid77");
    const retry = watchKakao("POE1");
    expect(retry.preparation.summary()).not.toContain("EACCES");
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(retry.preparation.summary()).toBe("");
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });
  it("clears a new automation watchdog when suppressing a duplicate launch", async () => {
    mocks.fsr.mockResolvedValue(undefined);
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
      getActiveAutomationWindow: () => window,
      hideAutomationWindow: vi.fn(),
    };
    const window = { isDestroyed: () => false };
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const url =
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user";
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    vi.clearAllMocks();
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(context.hideAutomationWindow).toHaveBeenCalledWith(
      window,
      "direct-launch-success",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("consumes one click until a new request, even past the old timeout or a bootstrap exit", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const context = {
      getConfig: () => ({ activeGame: "POE1" }),
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      watchKakao("POE1");
      expect(await launchKakaoGameDirect(context, url)).toBe(true);
      mocks.spawn.mock.results[0].value.emit("exit", 4, null);
      await vi.advanceTimersByTimeAsync(3000);
      await launchKakaoGameDirect(context, url);
      expect(mocks.spawn).toHaveBeenCalledOnce();

      watchKakao("POE1");
      expect(
        await launchKakaoGameDirect(context, url.replace("test", "next")),
      ).toBe(true);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      mocks.exists.mockClear();
      await vi.advanceTimersByTimeAsync(30000);
      // The first bootstrap's delayed log read must not inspect the new run.
      expect(mocks.exists).not.toHaveBeenCalled();
      await launchKakaoGameDirect(context, url.replace("test", "next"));
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches games without a global cooldown and rejects stale callbacks", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const config = { activeGame: "POE1" };
    const context = {
      getConfig: () => config,
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    watchKakao("POE1");
    await launchKakaoGameDirect(context, url);
    config.activeGame = "POE2";
    watchKakao("POE2");
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    await launchKakaoGameDirect(context, url.replace("poe1", "poe2"));
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.calls[1][0]).toMatch(/_x64_KG\.exe$/);
  });

  it("rejects callbacks during a document reset or after cancellation", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const attempt = watchKakao("POE2");
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe2|live|a.exe|test|user";
    attempt.resetting = true;
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
    attempt.resetting = false;
    attempt.cancel();
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("rejects protocol launches while FSR files are changing", async () => {
    mocks.fsrChanging = true;
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { currentKakaoAttempt } = await import("../game/poe1-navigation");
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    };
    expect(
      await launchKakaoGameDirect(
        context as never,
        "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
      ),
    ).toBe(false);
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(currentKakaoAttempt()?.current()).toBe(false);
    expect(mocks.installPath).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fsr).not.toHaveBeenCalled();
  });
  it("stops the web watchdog before waiting for FSR preparation", async () => {
    let complete!: () => void;
    mocks.fsr.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const context = {
      getConfig: () => ({ activeGame: "POE2", fsrLiteEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    const { launchKakaoGameDirect, isKakaoGameLaunchPending } =
      await import("../game/KakaoDirectLaunch");
    const pending = launchKakaoGameDirect(
      context as never,
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
    );
    await vi.waitFor(() => expect(mocks.fsr).toHaveBeenCalled());
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(isKakaoGameLaunchPending()).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
    await launchKakaoGameDirect(
      context as never,
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
    );
    expect(mocks.fsr).toHaveBeenCalledOnce();
    complete();
    expect(await pending).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(isKakaoGameLaunchPending()).toBe(false);
  });

  it("reports preparation failures explicitly without keeping a stale watchdog", async () => {
    mocks.fsr.mockRejectedValue(new Error("FSR preparation failed"));
    const context = {
      getConfig: () => ({ activeGame: "POE2", fsrLiteEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    const { launchKakaoGameDirect, isKakaoGameLaunchPending } =
      await import("../game/KakaoDirectLaunch");
    expect(
      await launchKakaoGameDirect(
        context as never,
        "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
      ),
    ).toBe(false);
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(mocks.dialog).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("FSR preparation failed"),
      }),
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(isKakaoGameLaunchPending()).toBe(false);
  });
});
