// @vitest-environment node
import { EventEmitter } from "node:events";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleManualSecurityCenterPCRequest,
  launchKakaoGameDirect,
  preparePCVerification,
} from "../game/KakaoDirectLaunch";
import { watchKakao } from "../game/poe1-navigation";

import type { BrowserWindow } from "electron";

const mocks = vi.hoisted(() => ({
  watch: vi.fn(),
  remember: vi.fn(),
  spawn: vi.fn(),
  readFile: vi.fn(),
  dialog: vi.fn(),
  ensureComputerHardwareId: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  starterHash: "",
}));

vi.mock("../kakao/pc-registration", () => ({ watchPCRegistration: mocks.watch }));
vi.mock("../game/pc-auto-proceed", async importOriginal => ({
  ...await importOriginal<object>(), rememberPCAutoProceed: mocks.remember,
}));
vi.mock("../game/computer-hardware-id", () => ({
  ensureComputerHardwareId: mocks.ensureComputerHardwareId,
}));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../game/graphics-cache", () => ({
  graphicsCacheArgs: vi.fn(async () => []),
}));
vi.mock("../game/fsr-patch", () => ({
  needsPatchIsolation: vi.fn(async () => false),
}));
vi.mock("../game/patch-storage", () => ({ checkPatchStorage: vi.fn() }));
vi.mock("../game/frame-generation", () => ({
  prepareFrameGeneration: vi.fn(),
}));
vi.mock("../game/fsr-lite", () => ({
  applyFsrLite: vi.fn(),
  applyMakoRenderer: vi.fn(),
  isGraphicsChangePending: () => false,
}));
vi.mock("../game/GameSetupInstaller", () => ({
  runGameSetupInstaller: vi.fn(),
}));
vi.mock("../utils/registry", () => ({ resolveGameInstallPath: vi.fn() }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/poe-sound-config", () => ({ applyPoe1QuietSound: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => true),
  statSync: vi.fn(),
  promises: { readFile: mocks.readFile },
}));
vi.mock("../game/official-starter", async () => {
  const hash = (await import("node:crypto"))
    .createHash("sha256")
    .update("official-starter-fixture")
    .digest("hex");
  mocks.starterHash = hash;
  return {
    pcStarter: "C:\\Kakaogames\\kakaogamesStarter\\KakaogamesStarter.exe",
    pcStarterHash: hash,
  };
});
vi.mock("electron", () => ({
  dialog: { showMessageBox: mocks.dialog },
}));
vi.mock("../utils/logger", () => ({
  getLogHistory: () => [],
  logger: { log: mocks.log, warn: mocks.warn, error: mocks.error },
}));

const SECURITY_PAGE = "https://security-center.kakaogames.com/pc/register";
const STARTER_EXE = "C:\\Kakaogames\\kakaogamesStarter\\KakaogamesStarter.exe";
const SECRET_TOKEN = "SECRET_PC_TOKEN_987654";

function createParentWindow(isDestroyed = () => false) {
  return Object.assign(new EventEmitter(), { isDestroyed }) as unknown as BrowserWindow;
}

function mockSpawnSuccess() {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  mocks.spawn.mockImplementationOnce(() => {
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  return child;
}

describe("handleManualSecurityCenterPCRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.spawn.mockReset();
    mocks.watch.mockReset();
    mocks.readFile.mockResolvedValue(Buffer.from("official-starter-fixture"));
    mocks.dialog.mockResolvedValue({ response: 1 });
    mocks.ensureComputerHardwareId.mockResolvedValue({ status: "preserved" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      "pcregisterV2 raw pipe",
      `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
      "등록",
    ],
    [
      "pcregisterV2 encoded pipe",
      `kakaogamesstarter://pcregisterV2%7Clive%7CPC%7C${SECRET_TOKEN}%7C0`,
      "등록",
    ],
    [
      "pcverifyV2 raw pipe",
      `KakaogamesStarter://pcverifyV2|live|PC|${SECRET_TOKEN}|0`,
      "확인",
    ],
    [
      "pcverifyV2 encoded pipe",
      `kakaogamesstarter://pcverifyV2%7Clive%7CPC%7C${SECRET_TOKEN}%7C0`,
      "확인",
    ],
  ])(
    "confirms and spawns the official starter for %s without leaking secrets",
    async (_label, url, action) => {
      const parentWindow = createParentWindow();
      const child = mockSpawnSuccess();

      const registrationScope = { key: "test", generation: 0 };
      const result = await handleManualSecurityCenterPCRequest({
        url,
        source: () => SECURITY_PAGE,
        parentWindow,
        registrationScope,
      });

      expect(result).toBe(true);
      expect(mocks.remember).not.toHaveBeenCalled();
      if (action === "등록") {
        expect(mocks.watch).toHaveBeenCalledExactlyOnceWith(parentWindow, expect.any(Function));
        mocks.watch.mock.calls[0][1]();
        expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(registrationScope);
      } else expect(mocks.watch).not.toHaveBeenCalled();
      expect(mocks.dialog).toHaveBeenCalledOnce();
      expect(mocks.dialog).toHaveBeenCalledWith(
        parentWindow,
        expect.objectContaining({
          type: "question",
          title: `카카오 지정 PC ${action}`,
          buttons: ["취소", `${action} 진행`],
          defaultId: 0,
          cancelId: 0,
        }),
      );
      expect(mocks.ensureComputerHardwareId).toHaveBeenCalledOnce();
      expect(mocks.ensureComputerHardwareId.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.spawn.mock.invocationCallOrder[0],
      );
      expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(STARTER_EXE, [url], {
        cwd: path.win32.dirname(STARTER_EXE),
        stdio: "ignore",
      });
      expect(child.unref).toHaveBeenCalledOnce();
      expect(parentWindow.listenerCount("closed")).toBe(0);

      const serialized = JSON.stringify([
        mocks.dialog.mock.calls,
        mocks.log.mock.calls,
        mocks.warn.mock.calls,
        mocks.error.mock.calls,
      ]);
      expect(serialized).not.toContain(SECRET_TOKEN);
      expect(serialized).not.toContain(url);
      expect(serialized).not.toContain(mocks.starterHash);
    },
  );

  it("dismisses a native prompt on game handoff and allows a newly opened window to retry", async () => {
    const parentWindow = createParentWindow();
    const request = { url: "kakaogamesstarter://pcverifyV2|live", source: () => SECURITY_PAGE, parentWindow };
    mocks.dialog.mockImplementationOnce((_parent, { signal }: { signal: AbortSignal }) =>
      new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({ response: 0 }), { once: true });
        parentWindow.emit("closed");
      }));
    expect(await handleManualSecurityCenterPCRequest(request)).toBe(false);
    expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
    expect(parentWindow.listenerCount("closed")).toBe(0);
    mockSpawnSuccess();
    expect(await handleManualSecurityCenterPCRequest({ ...request, parentWindow: createParentWindow() })).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("does not spawn when user cancels the confirmation dialog", async () => {
    mocks.dialog.mockResolvedValueOnce({ response: 0 });
    const result = await handleManualSecurityCenterPCRequest({
      url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
      source: () => SECURITY_PAGE,
      parentWindow: createParentWindow(),
    });

    expect(result).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledOnce();
    expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["pending", "complete"])("does not block a new security window after closing the old one (%s)", async state => {
    const parentWindow = createParentWindow();
    const request = { url: "kakaogamesstarter://pcverifyV2|live", source: () => SECURITY_PAGE, parentWindow };
    const read = Promise.withResolvers<Buffer>();
    if (state === "pending") mocks.readFile.mockReturnValueOnce(read.promise);
    else mocks.dialog.mockResolvedValueOnce({ response: 0 });
    const old = handleManualSecurityCenterPCRequest(request);
    if (state === "complete") await old;
    parentWindow.emit("closed");
    mockSpawnSuccess();
    const retry = handleManualSecurityCenterPCRequest({ ...request, parentWindow: createParentWindow() });
    read.resolve(Buffer.from("official-starter-fixture"));
    expect(await old).toBe(false);
    expect(await retry).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("discards starter read failures when the original verification page has gone", async () => {
    watchKakao("POE2");
    let page = SECURITY_PAGE;
    mocks.readFile.mockImplementationOnce(async () => {
      page = "";
      throw new Error("starter not available");
    });
    const context = { getConfig: () => ({ activeGame: "POE2", serviceChannel: "Kakao Games" }) } as never;
    await launchKakaoGameDirect(context, "kakaogamesstarter://pcverifyV2|live", () => page);
    expect(mocks.dialog).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "untrusted host",
      "https://security-center.kakaogames.com.example.org/pc/register",
      `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
    ],
    [
      "http origin",
      "http://security-center.kakaogames.com/pc/register",
      `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
    ],
    [
      "userinfo in origin",
      "https://user:pass@security-center.kakaogames.com/pc/register",
      `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
    ],
    [
      "poe1 launch command",
      SECURITY_PAGE,
      `KakaogamesStarter://poe1|live|PathOfExile_KG.exe|${SECRET_TOKEN}|user`,
    ],
    [
      "poe2 launch command",
      SECURITY_PAGE,
      `KakaogamesStarter://poe2|live|PathOfExile_KG.exe|${SECRET_TOKEN}|user`,
    ],
    [
      "daumgamestarter scheme",
      SECURITY_PAGE,
      `daumgamestarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
    ],
    [
      "null byte",
      SECURITY_PAGE,
      `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}%00|0`,
    ],
    [
      "double quote",
      SECURITY_PAGE,
      `KakaogamesStarter://pcregisterV2|live|PC|"${SECRET_TOKEN}"|0`,
    ],
    [
      "oversized URL",
      SECURITY_PAGE,
      `KakaogamesStarter://pcregisterV2|${"a".repeat(8200)}`,
    ],
  ])(
    "rejects %s without prompting, spawning, or consuming cooldown",
    async (_label, sourceUrl, protocolUrl) => {
      const parentWindow = createParentWindow();
      const rejected = await handleManualSecurityCenterPCRequest({
        url: protocolUrl,
        source: () => sourceUrl,
        parentWindow,
      });

      expect(rejected).toBe(false);
      expect(mocks.dialog).not.toHaveBeenCalled();
      expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();

      mockSpawnSuccess();
      const valid = await handleManualSecurityCenterPCRequest({
        url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
        source: () => SECURITY_PAGE,
        parentWindow,
      });
      expect(valid).toBe(true);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    },
  );

  it("shows unavailable info dialog when starter is missing (ENOENT)", async () => {
    const parentWindow = createParentWindow();
    mocks.readFile.mockRejectedValueOnce(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );

    const result = await handleManualSecurityCenterPCRequest({
      url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    expect(result).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledExactlyOnceWith(
      parentWindow,
      expect.objectContaining({ type: "info", title: "카카오 지정 PC 등록" }),
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("shows unavailable info dialog when starter hash mismatches before consent", async () => {
    const parentWindow = createParentWindow();
    mocks.readFile.mockResolvedValueOnce(Buffer.from("tampered-binary"));

    const result = await handleManualSecurityCenterPCRequest({
      url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    expect(result).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledExactlyOnceWith(
      parentWindow,
      expect.objectContaining({ type: "info", title: "카카오 지정 PC 등록" }),
    );
    expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("aborts and shows unavailable info dialog when starter changes during consent", async () => {
    const parentWindow = createParentWindow();
    mocks.dialog.mockImplementationOnce(async () => {
      mocks.readFile.mockResolvedValueOnce(Buffer.from("tampered-during-dialog"));
      return { response: 1 };
    });

    const result = await handleManualSecurityCenterPCRequest({
      url: `KakaogamesStarter://pcverifyV2|live|PC|${SECRET_TOKEN}|0`,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    expect(result).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledTimes(2);
    expect(mocks.dialog).toHaveBeenLastCalledWith(
      parentWindow,
      expect.objectContaining({ type: "info", title: "카카오 지정 PC 확인" }),
    );
    expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("does not touch the prefix when the starter changed after advance approval", async () => {
    watchKakao("POE2");
    const context = { getConfig: () => ({ activeGame: "POE2", serviceChannel: "Kakao Games" }) } as never;
    const frame = {};
    const source = () => SECURITY_PAGE;
    expect(await preparePCVerification(context, frame, source)).toBe(true);
    mocks.readFile.mockResolvedValueOnce(Buffer.from("updated"));
    await launchKakaoGameDirect(context, "kakaogamesstarter://pcverifyV2|live", source, frame);
    expect(mocks.ensureComputerHardwareId).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["page-change", "window-destroyed"] as const)(
    "does not spawn when %s occurs while consent dialog is open",
    async (change) => {
      let currentPage = SECURITY_PAGE;
      let destroyed = false;
      const parentWindow = createParentWindow(() => destroyed);

      mocks.dialog.mockImplementationOnce(async () => {
        if (change === "page-change") {
          currentPage = "https://security-center.kakaogames.com/other";
        } else {
          destroyed = true;
        }
        return { response: 1 };
      });

      const result = await handleManualSecurityCenterPCRequest({
        url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
        source: () => currentPage,
        parentWindow,
      });

      expect(result).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
    },
  );

  it.each(["spawn", "error"])("keeps an early registration result only after starter %s", async outcome => {
    const stop = vi.fn();
    mocks.watch.mockReturnValueOnce(stop);
    let page = SECURITY_PAGE;
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        page += "/completed";
        mocks.watch.mock.calls[0]?.[1]();
        child.emit(outcome);
      });
      return child;
    });
    const registrationScope = { key: "test", generation: 0 };
    const result = await handleManualSecurityCenterPCRequest({
      url: "kakaogamesstarter://pcregisterV2|live",
      source: () => page,
      parentWindow: createParentWindow(),
      registrationScope,
    });
    expect(result).toBe(outcome === "spawn");
    if (outcome === "spawn") expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(registrationScope);
    else {
      expect(stop).toHaveBeenCalledOnce();
      expect(mocks.remember).not.toHaveBeenCalled();
    }
  });

  it("still starts manual registration if the page observer is unavailable", async () => {
    mocks.watch.mockImplementationOnce(() => { throw new Error("observer unavailable"); });
    mockSpawnSuccess();
    const result = await handleManualSecurityCenterPCRequest({
      url: "kakaogamesstarter://pcregisterV2|live",
      source: () => SECURITY_PAGE,
      parentWindow: createParentWindow(),
      registrationScope: { key: "test", generation: 0 },
    });
    expect(result).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.remember).not.toHaveBeenCalled();
  });

  it("shows error dialog when spawning starter fails", async () => {
    const parentWindow = createParentWindow();
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn failed")));
      return child;
    });

    const result = await handleManualSecurityCenterPCRequest({
      url: `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    expect(result).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledTimes(2);
    expect(mocks.dialog).toHaveBeenLastCalledWith(
      parentWindow,
      expect.objectContaining({ type: "error", title: "카카오 지정 PC 등록" }),
    );
  });

  it("still spawns starter even if ensureComputerHardwareId rejects", async () => {
    const parentWindow = createParentWindow();
    const url = `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`;
    mocks.ensureComputerHardwareId.mockRejectedValueOnce(new Error("registry unavailable"));
    mockSpawnSuccess();

    const result = await handleManualSecurityCenterPCRequest({
      url,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    expect(result).toBe(true);
    expect(mocks.ensureComputerHardwareId).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(STARTER_EXE, [url], {
      cwd: path.win32.dirname(STARTER_EXE),
      stdio: "ignore",
    });
  });

  it.each(["closed", "navigated", "updated"])("rechecks the manual request after registry I/O (%s)", async change => {
    let closed = false;
    let page = SECURITY_PAGE;
    mocks.ensureComputerHardwareId.mockImplementationOnce(async (current: () => boolean) => {
      expect(current()).toBe(true);
      if (change === "closed") closed = true;
      if (change === "navigated") page += "/other";
      if (change === "updated") mocks.readFile.mockResolvedValueOnce(Buffer.from("changed"));
    });
    expect(await handleManualSecurityCenterPCRequest({
      url: "kakaogamesstarter://pcregisterV2|live",
      source: () => page,
      parentWindow: createParentWindow(() => closed),
    })).toBe(false);
    expect(mocks.ensureComputerHardwareId).toHaveBeenCalledOnce();
    expect(mocks.dialog).toHaveBeenCalledTimes(change === "updated" ? 2 : 1);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["POE1", "POE2"] as const)("drops a replaced %s launch during registry I/O", async game => {
    watchKakao(game);
    mocks.ensureComputerHardwareId.mockImplementationOnce(async () => { watchKakao(game); });
    const context = { getConfig: () => ({ activeGame: game, serviceChannel: "Kakao Games" }) } as never;
    await launchKakaoGameDirect(context, "kakaogamesstarter://pcverifyV2|live", () => SECURITY_PAGE);
    expect(mocks.ensureComputerHardwareId).toHaveBeenCalledOnce();
    expect(mocks.dialog).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("calls ensureComputerHardwareId before spawning starter in game launch PC verification path", async () => {
    watchKakao("POE2");
    mockSpawnSuccess();
    const url = `kakaogamesstarter://pcverifyV2%7Clive%7CPC%7C${SECRET_TOKEN}%7C0`;
    const context = {
      getConfig: () => ({ activeGame: "POE2", serviceChannel: "Kakao Games" }),
    } as never;

    await launchKakaoGameDirect(context, url, () => SECURITY_PAGE);

    expect(mocks.ensureComputerHardwareId).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.ensureComputerHardwareId.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.spawn.mock.invocationCallOrder[0],
    );
  });

  it("deduplicates concurrent and rapid repeat events while allowing retries and different actions", async () => {
    vi.useFakeTimers();
    const parentWindow = createParentWindow();
    const registerUrl = `KakaogamesStarter://pcregisterV2|live|PC|${SECRET_TOKEN}|0`;
    const verifyUrl = `KakaogamesStarter://pcverifyV2|live|PC|${SECRET_TOKEN}|0`;

    let resolveDialog!: (value: { response: number }) => void;
    mocks.dialog.mockImplementationOnce(
      () => new Promise<{ response: number }>((resolve) => { resolveDialog = resolve; }),
    );
    const child1 = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const child2 = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const child3 = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn
      .mockImplementationOnce(() => {
        queueMicrotask(() => child1.emit("spawn"));
        return child1;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => child2.emit("spawn"));
        return child2;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => child3.emit("spawn"));
        return child3;
      });

    const first = handleManualSecurityCenterPCRequest({
      url: registerUrl,
      source: () => SECURITY_PAGE,
      parentWindow,
    });
    const concurrentDup = handleManualSecurityCenterPCRequest({
      url: registerUrl,
      source: () => SECURITY_PAGE,
      parentWindow,
    });

    await vi.waitFor(() => expect(mocks.dialog).toHaveBeenCalledTimes(1));
    expect(await concurrentDup).toBe(false);
    resolveDialog({ response: 1 });
    await vi.runAllTimersAsync();
    expect(await first).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    // Same action within 1500ms cooldown is ignored.
    vi.advanceTimersByTime(1499);
    expect(
      await handleManualSecurityCenterPCRequest({
        url: registerUrl,
        source: () => SECURITY_PAGE,
        parentWindow,
      }),
    ).toBe(false);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    // Different action is allowed immediately even within previous action's cooldown.
    const verifyPromise = handleManualSecurityCenterPCRequest({
      url: verifyUrl,
      source: () => SECURITY_PAGE,
      parentWindow,
    });
    await vi.runAllTimersAsync();
    expect(await verifyPromise).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);

    // Same action after 1500ms cooldown is allowed again.
    vi.advanceTimersByTime(1500);
    const retryVerifyPromise = handleManualSecurityCenterPCRequest({
      url: verifyUrl,
      source: () => SECURITY_PAGE,
      parentWindow,
    });
    await vi.runAllTimersAsync();
    expect(await retryVerifyPromise).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
  });
});
