import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { windowsBinaryFixture } from "./windows-binary-fixture";
import {
  isGameSetupActive,
  runGameSetupInstaller,
  withInstallPathChange,
} from "../game/GameSetupInstaller";

const mocks = vi.hoisted(() => ({
  rm: vi.fn(async () => {}),
  spawn: vi.fn(),
  download: vi.fn(),
  write: vi.fn(),
  clearCache: vi.fn(),
  reconcile: vi.fn(async () => {}),
  context: {},
  error: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  default: { spawn: mocks.spawn },
  spawn: mocks.spawn,
}));
vi.mock("node:fs", () => ({
  default: { createWriteStream: mocks.write },
  createWriteStream: mocks.write,
}));
vi.mock("node:fs/promises", () => ({
  default: { mkdir: vi.fn() },
  mkdir: vi.fn(),
  mkdtemp: async () => "temp-unique",
  rm: mocks.rm,
  stat: async () => ({ size: setupFile.length }),
  open: async () => ({
    read: async (buffer: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = setupFile.copy(buffer, offset, position, position + length);
      return { bytesRead, buffer };
    },
    close: async () => {},
  }),
}));
vi.mock("axios", () => ({ default: { get: mocks.download } }));
vi.mock("electron", () => ({ app: { getPath: () => "C:\\temp" } }));
vi.mock("../context-provider", () => ({
  ContextProvider: { get: () => mocks.context },
}));
vi.mock("../utils/logger", () => ({
  logger: { log: vi.fn(), error: mocks.error },
}));
vi.mock("../utils/steamdeck-scan", () => ({
  clearSteamDeckScanCache: mocks.clearCache,
}));
vi.mock("../game/GameInstallStatusReconciler", () => ({
  reconcileGameInstallStatus: mocks.reconcile,
}));

let setupFile: Buffer;
let child: EventEmitter & { unref: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.clearAllMocks();
  setupFile = windowsBinaryFixture(false);
  child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  mocks.spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  mocks.download.mockImplementation(async () => ({ data: Readable.from([]) }));
  mocks.write.mockImplementation(
    () =>
      new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
  );
});
afterEach(() => {
  child.emit("exit", 0);
});

describe("official game setup completion", () => {
  it("cannot change a game path while setup, repair or another edit is active", async () => {
    const edit = vi.fn(async () => true);
    await expect(withInstallPathChange(() => true, edit)).rejects.toThrow("경로");
    await runGameSetupInstaller("Kakao Games", "POE2");
    await expect(withInstallPathChange(() => false, edit)).rejects.toThrow("경로");
    child.emit("exit", 0);
    await withInstallPathChange(() => false, async () => {
      await expect(withInstallPathChange(() => false, edit)).rejects.toThrow("경로");
      expect(await runGameSetupInstaller("Kakao Games", "POE1")).toMatchObject({ busy: true });
    });
    expect(edit).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("releases the installation lock after a failed registry edit", async () => {
    await expect(withInstallPathChange(() => false, async () => {
      expect(isGameSetupActive()).toBe(true);
      throw new Error("registry failed");
    })).rejects.toThrow("registry failed");
    expect(isGameSetupActive()).toBe(false);
    await expect(withInstallPathChange(() => false, async () => "ok")).resolves.toBe("ok");
  });

  it("rejects a second download and keeps the lock until installer exit", async () => {
    const first = runGameSetupInstaller("Kakao Games", "POE1");
    const second = runGameSetupInstaller("Kakao Games", "POE1");
    expect(await first).toEqual({ ok: true });
    expect(await second).toMatchObject({ ok: false, busy: true });
    expect(isGameSetupActive()).toBe(true);
    expect(await runGameSetupInstaller("Kakao Games", "POE2")).toMatchObject({
      ok: false,
      busy: true,
    });
    expect(mocks.download).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    child.emit("exit", 1);
    expect(isGameSetupActive()).toBe(false);
    expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(true);
  });

  it("refreshes installation status even if setup exits immediately", async () => {
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.emit("spawn");
        child.emit("exit", 1);
      });
      return child;
    });
    await runGameSetupInstaller("Kakao Games", "POE1");
    expect(isGameSetupActive()).toBe(false);
    expect(mocks.reconcile).toHaveBeenCalledOnce();
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it("rejects a full-length non-executable response and permits a retry", async () => {
    setupFile.write("<!");
    expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledOnce();
    setupFile = windowsBinaryFixture(false);
    expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(true);
  });
  it.each(["POE1", "POE2"] as const)(
    "rejects a truncated %s installer with no advertised size and retries",
    async (game) => {
      setupFile = setupFile.subarray(0, 1023);
      expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(isGameSetupActive()).toBe(false);
      expect(mocks.rm).toHaveBeenCalledOnce();
      setupFile = windowsBinaryFixture(false);
      expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(true);
    },
  );
  it.each([
    { status: 206, headers: { "content-length": "1024", "content-range": "bytes 0-1023/2000" } },
    { status: 200, headers: { "content-length": "2000", "content-encoding": "identity" } },
  ])("does not spawn a partial installer with a valid PE header ($status)", async (response) => {
    mocks.download.mockResolvedValueOnce({ ...response, data: Readable.from([setupFile]) });
    expect(await runGameSetupInstaller("Kakao Games", "POE2")).toMatchObject({ ok: false });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledOnce();
    expect(isGameSetupActive()).toBe(false);
    expect(await runGameSetupInstaller("Kakao Games", "POE2")).toEqual({ ok: true });
  });
  it.each([
    ["POE1", "PathOfExile_Setup.exe"],
    ["POE2", "PathOfExile2_Setup.exe"],
  ] as const)(
    "downloads and launches the selected %s installer",
    async (game, filename) => {
      expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(true);
      expect(mocks.download.mock.calls[0][0].split("/").pop()).toBe(filename);
      expect(mocks.spawn.mock.calls[0][0].split(/[\\/]/).pop()).toBe(filename);
    },
  );

  it.each(["POE1", "POE2"] as const)(
    "rejects truncated %s download",
    async (game) => {
      mocks.download.mockResolvedValueOnce({
        data: Readable.from(["abc"]),
        headers: { "content-length": "5" },
      });
      expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.rm).toHaveBeenCalled();
    },
  );
  it.each([0, 1])(
    "rechecks actual files after setup exits with code %i",
    async (code) => {
      expect(await runGameSetupInstaller("Kakao Games", "POE2")).toEqual({
        ok: true,
      });
      expect(mocks.reconcile).not.toHaveBeenCalled();

      child.emit("exit", code);

      expect(mocks.clearCache).toHaveBeenCalledOnce();
      expect(mocks.reconcile).toHaveBeenCalledWith(
        mocks.context,
        "Kakao Games",
        "POE2",
        {
          reason: "official-setup-exit",
        },
      );
      expect(mocks.clearCache.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.reconcile.mock.invocationCallOrder[0],
      );
    },
  );

  it("handles a setup process error without claiming installation succeeded", async () => {
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn failed")));
      return child;
    });
    expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(false);
    expect(mocks.rm).toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
  });
});
