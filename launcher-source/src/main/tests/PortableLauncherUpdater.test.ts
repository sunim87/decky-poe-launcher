import { EventEmitter } from "node:events";

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import {
  checkPortableLauncherUpdate,
  downloadPortableLauncherUpdate,
  restartForPortableLauncherUpdate,
  validateLauncherUpdate,
} from "../services/PortableLauncherUpdater";

const manifest = {
  schema: 1,
  build: 2,
  version: "1.4.2-sd.20",
  url: "https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.1/runtime.zip",
  size: 100,
  sha256: "a".repeat(64),
};
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
  get: vi.fn(),
  spawn: vi.fn(),
  quit: vi.fn(),
  guard: vi.fn(),
  requestId: "",
}));
vi.mock("node:fs/promises", () => ({
  default: { readFile: mocks.readFile, writeFile: mocks.writeFile },
  readFile: mocks.readFile,
  stat: mocks.stat,
  writeFile: mocks.writeFile,
  rm: mocks.rm,
}));
vi.mock("node:child_process", () => ({
  spawn: mocks.spawn,
  default: { spawn: mocks.spawn },
}));
vi.mock("axios", () => ({ default: { get: mocks.get } }));
vi.mock("electron", () => ({ app: { quit: mocks.quit } }));
vi.mock("../game/fsr-lite", () => ({ assertPoeStopped: mocks.guard }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("POE_LAUNCHER_BASE", "/home/deck/Applications/POE2-Launcher");
  mocks.guard.mockResolvedValue(undefined);
  mocks.stat.mockResolvedValue({ isFile: () => true, size: manifest.size });
  mocks.writeFile.mockResolvedValue(undefined);
  mocks.get.mockResolvedValue({ data: manifest });
  mocks.spawn.mockImplementation((_command, args) => {
    mocks.requestId = args[args.indexOf("--request-id") + 1];
    return { once: vi.fn() };
  });
  mocks.readFile.mockImplementation(async (file: string) =>
    JSON.stringify(
      file.endsWith(".launcher-build.json")
        ? { build: 1 }
        : file.endsWith("pending.json")
          ? manifest
          : {
              requestId: mocks.requestId,
              state: "downloaded",
              version: manifest.version,
            },
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe("launcher-only update integration", () => {
  it("defers automatic downloading if a game starts while the manifest is loading", async () => {
    const notify = vi.fn();
    let busy = false;
    mocks.get.mockImplementationOnce(async () => {
      busy = true;
      return { data: manifest };
    });
    await checkPortableLauncherUpdate(notify, () => busy);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith({ state: "idle" });
  });

  it("shares a double click on restart and excludes concurrent update checks", async () => {
    await Promise.all([
      restartForPortableLauncherUpdate(),
      restartForPortableLauncherUpdate(),
      checkPortableLauncherUpdate(vi.fn()),
    ]);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.writeFile).toHaveBeenCalledOnce();
    expect(mocks.quit).toHaveBeenCalledOnce();
  });

  it("withdraws a just-written restart flag if a game starts during the write", async () => {
    let busy = false;
    mocks.writeFile.mockImplementationOnce(async () => { busy = true; });
    await expect(restartForPortableLauncherUpdate(() => busy)).rejects.toThrow("진행 중");
    expect(mocks.rm).toHaveBeenCalledWith(mocks.writeFile.mock.calls[0][0], { force: true });
    expect(mocks.quit).not.toHaveBeenCalled();
  });
  it("removes a partially written restart flag on a disk error and permits retry", async () => {
    mocks.writeFile.mockRejectedValueOnce(new Error("no space"));
    await expect(restartForPortableLauncherUpdate()).rejects.toThrow("no space");
    expect(mocks.rm).toHaveBeenCalledWith(mocks.writeFile.mock.calls[0][0], { force: true });
    expect(mocks.quit).not.toHaveBeenCalled();
    await restartForPortableLauncherUpdate();
    expect(mocks.quit).toHaveBeenCalledOnce();
  });
  it("withdraws the restart request if quitting throws", async () => {
    mocks.quit.mockImplementationOnce(() => { throw new Error("quit failed"); });
    await expect(restartForPortableLauncherUpdate()).rejects.toThrow("quit failed");
    expect(mocks.rm).toHaveBeenCalledWith(mocks.writeFile.mock.calls[0][0], { force: true });
  });
  it("shares concurrent checks and downloads, then releases the lock on failure", async () => {
    const notify = vi.fn();
    mocks.get.mockRejectedValueOnce(Error("offline"));
    await expect(checkPortableLauncherUpdate(notify)).rejects.toThrow(
      "offline",
    );
    await Promise.all([
      checkPortableLauncherUpdate(notify),
      checkPortableLauncherUpdate(notify),
      downloadPortableLauncherUpdate(notify),
    ]);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith({
      state: "downloaded",
      version: manifest.version,
    });
  });
  it.each([{}, { build: -1 }, { build: "1" }, { build: 1.5 }])(
    "rejects an invalid local build %j",
    async (marker) => {
      mocks.readFile.mockResolvedValueOnce(JSON.stringify(marker));
      await expect(checkPortableLauncherUpdate(vi.fn())).rejects.toThrow(
        "복구",
      );
      expect(mocks.get).not.toHaveBeenCalled();
    },
  );
  it.each([
    { version: " " },
    { version: "x".repeat(81) },
    { sha256: [manifest.sha256] },
  ])("rejects malformed update metadata %j", (value) => {
    expect(() => validateLauncherUpdate({ ...manifest, ...value })).toThrow();
  });
  it("keeps the launcher open for missing, truncated or outdated downloads", async () => {
    mocks.stat
      .mockRejectedValueOnce(Error("missing"))
      .mockResolvedValueOnce({ isFile: () => true, size: manifest.size - 1 });
    for (let i = 0; i < 2; i++)
      await expect(restartForPortableLauncherUpdate()).rejects.toThrow(
        "업데이트 파일",
      );
    mocks.readFile
      .mockResolvedValueOnce(JSON.stringify(manifest))
      .mockResolvedValueOnce('{"build":2}');
    await expect(restartForPortableLauncherUpdate()).rejects.toThrow(
      "업데이트 파일",
    );
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.quit).not.toHaveBeenCalled();
  });
  it("rechecks launch activity before writing the restart flag", async () => {
    const busy = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    await expect(restartForPortableLauncherUpdate(busy)).rejects.toThrow(
      "진행 중",
    );
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.quit).not.toHaveBeenCalled();
  });
  it("reports a contested lock without disturbing the other request", async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    mocks.spawn.mockReturnValueOnce(child);
    mocks.readFile
      .mockResolvedValueOnce('{"build":1}')
      .mockResolvedValue(
        '{"requestId":"another", "state":"downloading","progress":75}',
      );
    const notify = vi.fn();
    const result = expect(checkPortableLauncherUpdate(notify)).rejects.toThrow(
      "다른 업데이트",
    );
    await vi.advanceTimersByTimeAsync(0);
    child.emit("exit", 75);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ progress: 75 }),
    );
  });
  it("stops waiting for a missing helper and accepts a new request", async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    mocks.spawn.mockReturnValueOnce(child);
    mocks.readFile
      .mockResolvedValueOnce('{"build":1}')
      .mockRejectedValue(Error("missing status"));
    const result = expect(checkPortableLauncherUpdate(vi.fn())).rejects.toThrow(
      "도우미",
    );
    await vi.advanceTimersByTimeAsync(0);
    child.emit("exit", 0);
    await vi.advanceTimersByTimeAsync(20000);
    await result;
    mocks.readFile.mockResolvedValue('{"build":2}');
    const notify = vi.fn();
    await checkPortableLauncherUpdate(notify);
    expect(notify).toHaveBeenLastCalledWith({ state: "idle" });
  });
  it.each([-3600000, 3600000])("measures helper timeouts across a clock correction of %i ms", async (jump) => {
    vi.useFakeTimers();
    let recovered = false;
    mocks.readFile.mockImplementation(async () => JSON.stringify({
      requestId: mocks.requestId, state: recovered ? "idle" : "starting",
    }));
    const attempt = downloadPortableLauncherUpdate(vi.fn()).then(
      () => "complete", (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(Date.now() + jump);
    await vi.advanceTimersByTimeAsync(19000);
    const result = await Promise.race([attempt, Promise.resolve("waiting")]);
    recovered = true;
    await vi.advanceTimersByTimeAsync(1000);
    await attempt;
    expect(result).toContain("도우미");
  });
  it("allows a slow download after Wine start.exe exits", async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    mocks.spawn.mockImplementationOnce((_command, args) => {
      mocks.requestId = args[args.indexOf("--request-id") + 1];
      return child;
    });
    let finished = false;
    mocks.readFile
      .mockResolvedValueOnce('{"build":1}')
      .mockImplementation(async () =>
        JSON.stringify({
          requestId: mocks.requestId,
          state: finished ? "downloaded" : "downloading",
          progress: 10,
          version: manifest.version,
        }),
      );
    const notify = vi.fn();
    const result = checkPortableLauncherUpdate(notify);
    await vi.advanceTimersByTimeAsync(0);
    child.emit("exit", 4);
    await vi.advanceTimersByTimeAsync(30000);
    finished = true;
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(notify).toHaveBeenLastCalledWith({
      state: "downloaded",
      version: manifest.version,
    });
  });
  it("stops replaying a frozen download, releases the lock and allows retry", async () => {
    vi.useFakeTimers();
    let frozen = true;
    mocks.readFile.mockImplementation(async () => JSON.stringify({
      requestId: mocks.requestId, state: frozen ? "downloading" : "downloaded",
      progress: 30, version: manifest.version,
    }));
    const notify = vi.fn();
    const attempt = downloadPortableLauncherUpdate(notify);
    const result = attempt.then(() => "complete", (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(125000);
    const status = await Promise.race([result, Promise.resolve("waiting")]);
    frozen = false;
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(status).toMatch(/진행되지/);
    expect(notify).toHaveBeenCalledTimes(2);
    await downloadPortableLauncherUpdate(notify);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith({ state: "downloaded", version: manifest.version });
  });

  it("allows slow downloads with growing files and only emits changed progress", async () => {
    vi.useFakeTimers();
    let finished = false;
    let size = 0;
    mocks.stat.mockImplementation(async () => ({ isFile: () => true, size: ++size }));
    mocks.readFile.mockImplementation(async () => JSON.stringify({
      requestId: mocks.requestId, state: finished ? "downloaded" : "downloading",
      progress: 5, version: manifest.version,
    }));
    const notify = vi.fn();
    const request = downloadPortableLauncherUpdate(notify);
    await vi.advanceTimersByTimeAsync(190000);
    finished = true;
    await vi.advanceTimersByTimeAsync(1000);
    await request;
    expect(notify).toHaveBeenCalledTimes(3);
    expect(mocks.stat).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ state: "downloaded", version: manifest.version });
  });

  it("automatically downloads a newer launcher through the Linux helper", async () => {
    const notify = vi.fn();
    await checkPortableLauncherUpdate(notify);
    expect(mocks.spawn).toHaveBeenCalledWith(
      expect.stringContaining("start.exe"),
      expect.arrayContaining(["/usr/bin/python3", "--download-only"]),
      expect.anything(),
    );
    expect(notify).toHaveBeenLastCalledWith({
      state: "downloaded",
      version: manifest.version,
    });
  });
  it("does not download an equal or older build", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ build: 2 }));
    const notify = vi.fn();
    await checkPortableLauncherUpdate(notify);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith({ state: "idle" });
  });
  it("refuses foreign update URLs", () => {
    expect(() =>
      validateLauncherUpdate({
        ...manifest,
        url: "https://example.com/runtime.zip",
      }),
    ).toThrow();
    const base = "https://github.com/sunim87/decky-poe-launcher/releases/download/";
    for (const rest of ["../../../other/a.zip", "v1/../a.zip", "%2e%2e/a.zip", "v1/a.zip?x=.zip", "v1/b/a.zip"])
      expect(() => validateLauncherUpdate({ ...manifest, url: base + rest })).toThrow();
  });
  it("does not quit or request restart while a game is running", async () => {
    mocks.guard.mockRejectedValueOnce(Error("Close game"));
    await expect(restartForPortableLauncherUpdate()).rejects.toThrow(
      "Close game",
    );
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.quit).not.toHaveBeenCalled();
  });
  it("requests wrapper restart only after validating a pending update", async () => {
    await restartForPortableLauncherUpdate();
    expect(mocks.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("launcher-update-restart.flag"),
      "restart",
      "utf8",
    );
    expect(mocks.quit).toHaveBeenCalledOnce();
  });
});
