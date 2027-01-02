import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { windowsBinaryFixture } from "./windows-binary-fixture";
import { lastFailures } from "../game/failure-report";
import {
  isGameSetupActive,
  runGameSetupInstaller,
  withInstallPathChange,
} from "../game/GameSetupInstaller";

const mocks = vi.hoisted(() => ({
  mkdir: vi.fn(),
  rm: vi.fn(async () => {}),
  spawn: vi.fn(),
  download: vi.fn(),
  write: vi.fn(),
  clearCache: vi.fn(),
  reconcile: vi.fn(async () => {}),
  inspectPaths: vi.fn(),
  send: vi.fn(),
  context: {} as Record<string, unknown>,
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
  default: { mkdir: mocks.mkdir },
  mkdir: mocks.mkdir,
  mkdtemp: async () => "temp-unique",
  rm: mocks.rm,
  stat: async () => ({ size: setupFile.length }),
  open: async () => ({
    read: async (buffer: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = setupFile.copy(buffer, offset, position, Math.min(readEnd, position + Math.min(length, chunk)));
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
vi.mock("../utils/registry", () => ({
  getGameInstallPathDiagnostics: mocks.inspectPaths,
}));

let setupFile: Buffer;
let chunk: number;
let readEnd: number;
let child: EventEmitter & { unref: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mainWindow = { isDestroyed: () => false, webContents: { send: mocks.send } };
  mocks.inspectPaths.mockResolvedValue({ config: {}, registry: {} });
  setupFile = windowsBinaryFixture(false);
  chunk = readEnd = Infinity;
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
  it.each(["config", "registry"])("does not reinstall a game found in %s when taking the setup lock", async source => {
    mocks.inspectPaths.mockResolvedValueOnce({ config: {}, registry: {},
      [source]: { path: "D:\\PRIVATE", verification: "valid" } });
    const result = await runGameSetupInstaller("Kakao Games", "POE1");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("이미 설치");
    expect(result.error).not.toContain("PRIVATE");
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
  });

  it("does not start an installer if the same folder gained a client during download", async () => {
    const config = { path: "D:\\POE2", verification: "missing" };
    mocks.inspectPaths.mockResolvedValueOnce({config, registry: {}})
      .mockResolvedValueOnce({config: {...config, verification: "valid"}, registry: {}});
    const result = await runGameSetupInstaller("Kakao Games", "POE2");
    expect(result.ok).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledOnce();
    expect(isGameSetupActive()).toBe(false);
  });

  it.each(["config", "registry"] as const)("blocks unresolved %s paths before downloading", async source => {
    mocks.inspectPaths.mockResolvedValueOnce({ config: {}, registry: {},
      [source]: { path: "D:\\PRIVATE", verification: "unknown", error: "PRIVATE" } });
    const result = await runGameSetupInstaller("Kakao Games", "POE1");
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain("PRIVATE");
    expect(mocks.download).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
  });

  it.each(["config", "registry", "changed", "error", "read-failed"])(
    "rechecks %s at launch after downloading and releases temporary files and lock", async source => {
      mocks.inspectPaths.mockResolvedValueOnce({config: {}, registry: {}});
      if (source === "error") mocks.inspectPaths.mockRejectedValueOnce(new Error("PRIVATE"));
      else if (source === "changed") mocks.inspectPaths.mockResolvedValueOnce({config: {path: "D:\\PRIVATE"}, registry: {}});
      else if (source === "read-failed") mocks.inspectPaths.mockResolvedValueOnce({config: {}, registry: {state: "read-failed"}});
      else mocks.inspectPaths.mockResolvedValueOnce({config: {}, registry: {}, [source]: {recoveryPending: true}});
      const result = await runGameSetupInstaller("Kakao Games", "POE2");
      expect(result.ok).toBe(false);
      expect(result.error).not.toContain("PRIVATE");
      expect(mocks.download).toHaveBeenCalledOnce();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.rm).toHaveBeenCalledOnce();
      expect(isGameSetupActive()).toBe(false);
      expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(true);
    });

  it.each(["config", "registry", "read error"])("checks for pending recovery inside the setup lock (%s)", async source => {
    mocks.inspectPaths.mockImplementationOnce(async () => {
      expect(isGameSetupActive()).toBe(true);
      if (source === "read error") throw new Error("PRIVATE");
      return { config: {}, registry: {}, [source]: { recoveryPending: true } };
    });
    const blocked = await runGameSetupInstaller("Kakao Games", "POE2");
    expect(mocks.inspectPaths).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain(source === "read error" ? "설치 경로" : ".poe-remove-recovery");
    expect(blocked.error).not.toContain("PRIVATE");
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
    expect((await runGameSetupInstaller("Kakao Games", "POE1")).ok).toBe(true);
  });

  it.each(["POE1", "POE2"] as const)("rejects early EOF but accepts a complete %s installer read in fragments", async game => {
    chunk = 7;
    readEnd = 63;
    expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
    readEnd = setupFile.length;
    expect((await runGameSetupInstaller("Kakao Games", game)).ok).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
  it.each(["POE1", "POE2"] as const)(
    "%s reports HTTP failures without URLs and retries the same setup",
    async (game) => {
      const body = Readable.from(["PRIVATE"]);
      mocks.download.mockRejectedValueOnce({
        message: "https://example.invalid/?token=PRIVATE",
        response: { status: 503, data: body },
      });
      const result = await runGameSetupInstaller("Kakao Games", game);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/설치 다운로드 실패.*HTTP 503/);
      expect(result.error).not.toMatch(/PRIVATE|https/);
      expect(body.destroyed).toBe(true);
      expect(lastFailures(game, "Kakao Games", null)).toContain("HTTP 503");
      expect(isGameSetupActive()).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.rm).toHaveBeenCalledOnce();
      expect(await runGameSetupInstaller("Kakao Games", game)).toEqual({ ok: true });
      expect(mocks.download.mock.calls[1][0]).toBe(mocks.download.mock.calls[0][0]);
    },
  );

  it.each([
    ["ENOTFOUND", "서버 주소"],
    ["ETIMEDOUT", "시간이 초과"],
    ["ECONNRESET", "통신"],
    ["CERT_HAS_EXPIRED", "인증서"],
    ["PRIVATE", "인터넷 연결"],
  ])("reports a safe cause for %s during download", async (code, expected) => {
    mocks.download.mockRejectedValueOnce({ code, message: "Bearer PRIVATE" });
    const result = await runGameSetupInstaller("Kakao Games", "POE2");
    expect(result.error).toContain(expected);
    expect(result.error).not.toContain("PRIVATE");
    expect(mocks.error.mock.calls.flat().join(" ")).not.toContain("PRIVATE");
    expect(isGameSetupActive()).toBe(false);
  });

  it.each([
    ["POE1", "ECONNRESET"],
    ["POE2", "ECONNRESET"],
    ["POE1", "ERR_STREAM_PREMATURE_CLOSE"],
    ["POE2", "ERR_STREAM_PREMATURE_CLOSE"],
  ] as const)("labels a mid-stream %s %s as a download failure and allows retry", async (game, code) => {
    const stream = new Readable({
      read() {
        this.push(Buffer.from("partial"));
        if (code === "ERR_STREAM_PREMATURE_CLOSE") this.destroy();
        else this.destroy(Object.assign(new Error("PRIVATE"), { code }));
      },
    });
    mocks.download.mockResolvedValueOnce({ data: stream });
    const failed = await runGameSetupInstaller("Kakao Games", game);
    expect(failed.error).toContain("설치 다운로드 실패");
    expect(failed.error).toContain(code);
    const log = lastFailures(game, "Kakao", null);
    expect(log).toMatch(/설치 다운로드 실패.*네트워크/);
    expect(log).toContain(code);
    expect(log).not.toContain("PRIVATE");
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledOnce();
    expect(await runGameSetupInstaller("Kakao Games", game)).toEqual({ ok: true });
  });

  it("distinguishes temp permissions and disk full without exposing paths", async () => {
    const message = "C:\\Users\\PRIVATE\\Temp";
    mocks.mkdir.mockRejectedValueOnce({ code: "EACCES", message });
    const temp = await runGameSetupInstaller("Kakao Games", "POE1");
    expect(temp.error).toMatch(/설치 임시 폴더 실패.*EACCES.*권한/);
    expect(temp.error).not.toContain("PRIVATE");
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.rm).not.toHaveBeenCalled();
    mocks.write.mockImplementationOnce(() => {
      throw Object.assign(new Error(message), { code: "ENOSPC" });
    });
    const save = await runGameSetupInstaller("Kakao Games", "POE1");
    expect(save.error).toMatch(/설치 파일 저장 실패.*저장 공간.*ENOSPC/);
    expect(save.error).not.toMatch(/PRIVATE|C:\\/);
    expect(mocks.rm).toHaveBeenCalledOnce();
    expect(await runGameSetupInstaller("Kakao Games", "POE1")).toEqual({ ok: true });
  });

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
    expect(await runGameSetupInstaller("Kakao Games", "POE2")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/설치 파일 검증 실패.*형식/),
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(lastFailures("POE2", "Kakao Games", null)).toContain("실행 파일 형식·크기 오류");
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
    expect(await runGameSetupInstaller("Kakao Games", "POE2")).toMatchObject({
      ok: false,
      error: expect.stringContaining("다운로드가 완료되지 않았습니다"),
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(lastFailures("POE2", "Kakao Games", null)).toContain("설치 파일 다운로드 미완료");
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
      expect(mocks.download.mock.calls[0][1].headers).toMatchObject({ "Accept-Encoding": "identity" });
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

  it.each([
    ["missing", 0, {}], ["missing", 1, {}], ["missing", null, {}],
    ["installed", 0, { registry: { path: "D:\\PRIVATE", verification: "valid" } }],
    ["installed", 1, { config: { path: "D:\\PRIVATE", verification: "valid" } }],
    ["unknown", 1, { registry: { state: "read-failed" } }],
    ["unknown", 0, { config: { recoveryPending: true } }],
    ["unknown", 0, null],
  ] as const)("reports %s after exit code %s from rechecked files", async (state, exitCode, paths) => {
    await runGameSetupInstaller("Kakao Games", "POE2");
    expect(mocks.send).not.toHaveBeenCalled();
    if (paths) mocks.inspectPaths.mockResolvedValueOnce({ config: {}, registry: {}, ...paths });
    else mocks.inspectPaths.mockRejectedValueOnce(new Error("PRIVATE"));
    child.emit("exit", exitCode);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send).toHaveBeenCalledWith("game-install:setup-exit",
      { serviceId: "Kakao Games", gameId: "POE2", state, exitCode });
    expect(mocks.reconcile.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.inspectPaths.mock.invocationCallOrder.at(-1)!);
    expect(JSON.stringify(mocks.send.mock.calls)).not.toContain("PRIVATE");
    if (state !== "installed") {
      const log = lastFailures("POE2", "Kakao", null);
      expect(log).toContain(`종료 코드 ${exitCode ?? "미확인"} · 게임 파일 미확인`);
      expect(log).not.toContain("PRIVATE");
    }
  });

  it("still reports the result when the status refresh fails", async () => {
    await runGameSetupInstaller("Kakao Games", "POE2");
    mocks.reconcile.mockRejectedValueOnce(new Error("busy"));
    child.emit("exit", 1);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  });

  it("drops a slow result once the same game is being installed again", async () => {
    await runGameSetupInstaller("Kakao Games", "POE2");
    let finish!: () => void;
    mocks.reconcile.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    child.emit("exit", 1);
    expect((await runGameSetupInstaller("Kakao Games", "POE2")).ok).toBe(true);
    finish();
    await new Promise(resolve => setTimeout(resolve));
    expect(mocks.send).not.toHaveBeenCalled();
    child.emit("exit", 0);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  });

  it("does not contact a closed launcher window", async () => {
    await runGameSetupInstaller("Kakao Games", "POE2");
    mocks.context.mainWindow = { isDestroyed: () => true, webContents: { send: mocks.send } };
    child.emit("exit", 1);
    await vi.waitFor(() => expect(lastFailures("POE2", "Kakao", null)).toContain("종료 코드 1"));
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("handles a setup process error without claiming installation succeeded", async () => {
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn failed PRIVATE")));
      return child;
    });
    const result = await runGameSetupInstaller("Kakao Games", "POE2");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("설치 파일 실행 실패");
    expect(result.error).not.toContain("PRIVATE");
    expect(mocks.rm).toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
  });
});
