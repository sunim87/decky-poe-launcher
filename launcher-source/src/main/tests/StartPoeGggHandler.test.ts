// @vitest-environment node
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { StartPoeGggHandler } from "../events/handlers/StartPoeGggHandler";
import { EventType, type AppContext } from "../events/types";

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  history: vi.fn(),
  prepare: vi.fn(),
  cache: vi.fn(),
  spawn: vi.fn(),
  record: vi.fn(),
  wine: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: mocks.emit } }));
vi.mock("../game/frame-generation", () => ({ prepareUnixHelper: mocks.prepare }));
vi.mock("../game/graphics-cache", () => ({ graphicsCacheArgs: mocks.cache }));
vi.mock("../game/patch-storage", () => ({ checkPatchStorage: vi.fn() }));
vi.mock("../game/bug-report", () => ({ beginLauncherHistory: mocks.history }));
vi.mock("../game/failure-report", () => ({ failed: vi.fn(), scope: vi.fn() }));
vi.mock("../game/report-session", () => ({
  beginReportRun: async () => undefined,
  recordRun: mocks.record,
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: mocks.wine }));
vi.mock("../utils/logger", () => ({ logger: { log: vi.fn(), error: vi.fn() } }));
vi.mock("../utils/registry", () => ({
  getGameInstallPath: async () => "D:\\Path of Exile",
  verifyGameInstallPath: async () => ({
    status: "valid",
    executablePath: "D:\\Path of Exile\\PathOfExile.exe",
  }),
}));

const dir = "D:\\Path of Exile";
const exe = dir + "\\PathOfExile.exe";
const helper = "/prefix/launcher scripts/launch.sh";
const workingDirectory = "/prefix/pfx/dosdevices/d:/Path of Exile";
const env = { POE_PROTON_PATH: "/steam tools/proton" };
const context = {
  getConfig: () => ({ activeGame: "POE1", serviceChannel: "GGG" }),
} as AppContext;

function launch(gameId: "POE1" | "POE2" = "POE1") {
  return StartPoeGggHandler.handle({
    type: EventType.UI_GAME_START_CLICK,
    payload: { gameId, serviceId: "GGG" },
  }, context);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("POE_LAUNCHER_THP_DISABLED", "1");
  vi.stubEnv("POE_LAUNCHER_BASE", "/home/deck/POE Launcher");
  mocks.wine.mockReturnValue(true);
  mocks.cache.mockResolvedValue(["--no-lmdb"]);
  mocks.prepare.mockResolvedValue({ helper, workingDirectory, env });
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});
afterEach(() => vi.unstubAllEnvs());

it.each(["POE1", "POE2"] as const)(
  "uses the THP reset helper and resolved Proton for GGG %s",
  async game => {
    await launch(game);
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(expect.any(Object), exe, game);
    expect(mocks.prepare.mock.calls[0][0]).not.toBe(process.env);
    expect(mocks.cache).toHaveBeenCalledExactlyOnceWith(game, env, dir, "GGG");
    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
      "C:\\windows\\system32\\start.exe",
      ["/wait", "/unix", "/bin/bash", helper, workingDirectory, exe, "--no-lmdb"],
      { cwd: dir, detached: true, stdio: "ignore", env },
    );
    expect(mocks.record).toHaveBeenCalledWith(dir, game, "GGG", env, "", helper, "normal", true);
    expect(mocks.history.mock.calls[0][2].summary()).toBe("");
  },
);

it.each([
  [false, "1", "/base"],
  [true, undefined, "/base"],
  [true, "0", "/base"],
  [true, "1", undefined],
  [true, "1", "relative/path"],
  [true, "1", "/base\nother"],
] as const)("retains direct GGG launch on Wine %s, marker %s, base %s", async (wine, marker, base) => {
  mocks.wine.mockReturnValue(wine);
  vi.stubEnv("POE_LAUNCHER_THP_DISABLED", marker);
  vi.stubEnv("POE_LAUNCHER_BASE", base);
  await launch();
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(exe, ["--no-lmdb"], {
    cwd: dir, detached: true, stdio: "ignore",
  });
});

it("reports a helper preparation failure without launching under the wrong policy", async () => {
  mocks.prepare.mockRejectedValueOnce(new Error("Proton 실행 파일을 찾지 못했습니다. /home/Alice/tool"));
  await launch();
  const summary = mocks.history.mock.calls[0][2].summary();
  expect(summary).toContain("실행 도우미 준비");
  expect(summary).toContain("Proton 실행 파일을 찾지 못했습니다");
  expect(summary).not.toContain("Alice");
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.emit).toHaveBeenLastCalledWith(
    EventType.GAME_STATUS_CHANGE, context,
    expect.objectContaining({ status: "error", errorCode: "LAUNCH_FAILED" }),
  );
});
