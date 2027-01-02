import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { GameStateProvider } from "./contexts/GameStateContext";
import { DEFAULT_CONFIG } from "../shared/config";

import type {
  ActiveGame,
  ElectronAPI,
  GameInstallPathDiagnostics,
  GameSetupExit,
  ServiceChannel,
} from "../shared/types";

function missing(
  serviceId: ServiceChannel,
  gameId: ActiveGame,
): GameInstallPathDiagnostics {
  return {
    serviceId,
    gameId,
    executableName: "PathOfExile_KG.exe",
    config: {
      source: "config",
      path: null,
      state: "empty",
      verification: "not-checked",
    },
    registry: {
      source: "registry",
      path: null,
      state: "key-missing",
      verification: "not-checked",
      registryPath: "fixture",
      registryValueName: "InstallPath",
    },
    hasPathConflict: false,
    isPathConflictAcknowledged: false,
    recommendedSource: null,
  };
}

const diagnose = vi.fn(async (service: ServiceChannel, game: ActiveGame) =>
  missing(service, game),
);
const setup = vi.fn<ElectronAPI["runGameSetupInstaller"]>(async () => ({ ok: true }));
const pick = vi.fn();
const storage = vi.fn<NonNullable<ElectronAPI["getInstallStorage"]>>();
const storageText = () => document.querySelector(".game-path-storage")?.textContent;
let exitSetup!: (result: GameSetupExit) => void;
const banner = () => button(".game-path-error-banner");
let root: Root;
const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const install = () => button(".game-path-modal-footer .primary");
const click = async (element: HTMLButtonElement) =>
  act(async () => element.click());
async function select(game: ActiveGame) {
  await click(button(".game-path-game-select .game-path-context-trigger"));
  const options = document.querySelectorAll<HTMLButtonElement>(
    ".game-path-game-select .game-path-context-item",
  );
  await click(
    Array.from(options).find((option) => option.textContent === game)!,
  );
}

beforeEach(async () => {
  storage.mockReset().mockResolvedValue([{ label: "내장 저장공간", availableBytes: 100e9 }]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "electronAPI",
    new Proxy<Record<string, unknown>>(
      {
        getConfig: async () => ({
          ...DEFAULT_CONFIG,
          activeGame: "POE1",
          serviceChannel: "Kakao Games",
        }),
        getGameStatus: async (
          gameId: ActiveGame,
          serviceId: ServiceChannel,
        ) => ({ gameId, serviceId, status: "uninstalled" }),
        getGameInstallPathDiagnostics: diagnose,
        runGameSetupInstaller: setup,
        getInstallStorage: storage,
        onGameSetupExit: (callback: typeof exitSetup) => { exitSetup = callback; return () => {}; },
        pickGameInstallPath: pick,
        getNews: async () => [],
        getNewsCache: async () => [],
        font: {
          onFontUpdated: () => () => {},
          onDownloadProgress: () => () => {},
        },
        remoteVersion: { resolve: async () => null, onUpdated: () => () => {} },
      },
      {
        get(target, key: string) {
          return (
            target[key] ??
            (key.startsWith("on") ? () => () => {} : async () => null)
          );
        },
      },
    ),
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <GameStateProvider>
        <App />
      </GameStateProvider>,
    ),
  );
  expect(button(".main-start__link").textContent).toContain("설치하기");
  await click(button(".main-start__link"));
  expect(install().disabled).toBe(false);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("launches the selected POE2 installer when the main screen is still POE1", async () => {
  await select("POE2");
  expect(install()?.textContent).toContain("설치하기");
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it.each(["game", "service"])("keeps B inside the path dialog's %s menu", async (name) => {
  const trigger = button(`.game-path-${name}-select .game-path-context-trigger`);
  await click(trigger);
  const option = button(".game-path-context-item.is-selected");
  expect(document.activeElement).toBe(option);
  expect(option.closest('[aria-modal="true"]')).toBe(button(".game-path-context-menu"));
  const escape = new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  });
  await act(async () => { option.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(true);
  expect(button(".game-path-context-menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(install().disabled).toBe(false);
});

it("waits for the new status after saving a path before allowing another install", async () => {
  const data = missing("Kakao Games", "POE1");
  Object.assign(data.config, { path: "C:\\POE1", state: "found", verification: "valid" });
  pick.mockResolvedValueOnce({ ok: true, diagnostics: data });
  let finish!: () => void;
  const status = vi.spyOn(window.electronAPI, "getGameStatus").mockImplementationOnce(
    () => new Promise((resolve) => {
      finish = () => resolve({ gameId: "POE1", serviceId: "Kakao Games", status: "idle" });
    }),
  );
  await click(button(".game-path-manual-row button"));
  await click(button(".game-path-modal-footer .ghost"));
  const start = button(".main-start__link");
  expect(status).toHaveBeenCalledExactlyOnceWith("POE1", "Kakao Games");
  expect(start.disabled).toBe(true);
  expect(button(".status-manual-path-button")).toBeNull();
  await click(start);
  expect(install()).toBeNull();
  await act(async () => finish());
  expect(start.disabled).toBe(false);
  expect(start.textContent).toContain("게임 시작");
});

it("keeps setup locked through repeated clicks and outside taps during download", async () => {
  let done!: (result: { ok: boolean }) => void;
  setup.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
  const submit = install();
  await act(async () => { submit.click(); submit.click(); });
  expect(setup).toHaveBeenCalledTimes(1);
  expect(install().disabled).toBe(true);
  await click(button(".game-path-modal-overlay"));
  expect(install().textContent).toContain("준비 중");
  await act(async () => done({ ok: true }));
  expect(install().disabled).toBe(true);
  expect(install().textContent).toContain("설치 프로그램 실행 중");
  await click(install());
  expect(setup).toHaveBeenCalledTimes(1);
});

it("discards a pending install preflight after the launcher view unmounts", async () => {
  let finish!: () => void;
  diagnose.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve(missing("Kakao Games", "POE1"));
  }));
  await click(install());
  expect(install().disabled).toBe(true);
  await act(async () => root.render(null));
  await act(async () => finish());
  expect(setup).not.toHaveBeenCalled();
});

it("does not resync a released game view on a slow recovery recheck", async () => {
  const paused = missing("Kakao Games", "POE2");
  Object.assign(paused.config, {
    path: "C:\\POE2", state: "found", verification: "unknown", recoveryPending: true,
  });
  diagnose.mockResolvedValueOnce(paused);
  await select("POE2");
  let finish!: () => void;
  diagnose.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve(missing("Kakao Games", "POE2"));
  }));
  const status = vi.spyOn(window.electronAPI, "getGameStatus");
  await click(button(".game-path-action.retry"));
  await act(async () => root.render(null));
  await act(async () => finish());
  expect(status).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
});

it("shows a busy installer response instead of launching a second download", async () => {
  const open = vi.fn();
  vi.stubGlobal("open", open);
  const busy = { ok: false, busy: true, error: "게임 설치가 이미 진행 중입니다." };
  setup.mockResolvedValueOnce(busy);
  await click(install());
  expect(open).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(busy.error);
  expect(install().disabled).toBe(false);
});

it.each(["POE1", "POE2"] as const)("keeps %s installation errors local and retries only on request", async (game) => {
  const open = vi.fn();
  vi.stubGlobal("open", open);
  if (game === "POE2") await select(game);
  const error = "설치 다운로드 실패 · 다운로드 서버가 오류를 반환했습니다 (HTTP 503).";
  setup.mockResolvedValueOnce({ ok: false, error });
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", game);
  expect(button('.game-path-error-banner[role="alert"]').textContent).toContain(error);
  expect(install().textContent).toContain("설치 재시도");
  expect(document.activeElement).toBe(install());
  let finish!: () => void;
  setup.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ ok: true });
  }));
  const retry = install();
  await act(async () => { retry.click(); retry.click(); });
  expect(setup).toHaveBeenCalledTimes(2);
  expect(setup).toHaveBeenLastCalledWith("Kakao Games", game);
  expect(install().disabled).toBe(true);
  expect(button(".game-path-error-banner")).toBeNull();
  await act(async () => finish());
  expect(install().disabled).toBe(true);
  expect(banner().getAttribute("role")).toBe("status");
  expect(open).not.toHaveBeenCalled();
});

it("handles a rejected IPC call and an empty failure without exposing private details or opening a browser", async () => {
  const open = vi.fn();
  vi.stubGlobal("open", open);
  setup.mockRejectedValueOnce(new Error("https://private.example/?token=secret"))
    .mockResolvedValueOnce({ ok: false });
  await click(install());
  expect(button(".game-path-error-banner").textContent).toContain("요청을 전달하지 못했습니다");
  expect(document.body.textContent).not.toMatch(/secret|private\.example/);
  await click(install());
  expect(button(".game-path-error-banner").textContent).toContain("응답을 받지 못했습니다");
  expect(install().disabled).toBe(false);
  await click(install());
  expect(install().textContent).toContain("설치 프로그램 실행 중");
  expect(open).not.toHaveBeenCalled();
});

function found(game: ActiveGame, source: "config" | "registry" = "registry") {
  const data = missing("Kakao Games", game);
  Object.assign(data[source], { path: "C:\\PRIVATE", state: "found", verification: "valid" });
  return data;
}
const exited = (gameId: ActiveGame, state: GameSetupExit["state"], exitCode: number | null) =>
  act(async () => exitSetup({ serviceId: "Kakao Games", gameId, state, exitCode }));

it.each([[1, "취소되었거나 완료되지"], [0, "실행 파일을 찾지 못했습니다"], [null, "실행 파일을 찾지 못했습니다"]] as const)(
  "offers a retry when setup exits with %s and no game files", async (code, text) => {
    await select("POE2");
    await click(install());
    await exited("POE2", "missing", code);
    expect(banner().getAttribute("role")).toBe("alert");
    expect(banner().textContent).toContain(text);
    expect(install().textContent).toContain("설치 재시도");
    expect(document.activeElement).toBe(install());
    await click(install());
    expect(setup).toHaveBeenCalledTimes(2);
    expect(setup).toHaveBeenLastCalledWith("Kakao Games", "POE2");
    expect(banner().getAttribute("role")).toBe("status");
  });

it.each([0, 1])("shows how to start after setup exits with %s and valid files", async code => {
  await select("POE2");
  await click(install());
  diagnose.mockResolvedValueOnce(found("POE2"));
  await exited("POE2", "installed", code);
  expect(banner().getAttribute("role")).toBe("status");
  expect(banner().textContent).toContain("‘이 경로 사용’");
  expect(banner().textContent).toContain("‘게임 시작’");
  expect(banner().textContent?.includes("오류 코드 1")).toBe(code === 1);
  expect(banner().textContent).not.toContain("PRIVATE");
  expect(install().disabled).toBe(true);
  expect(setup).toHaveBeenCalledOnce();
});

it("reopens an unfinished setup after the dialog was closed, but not a completed one", async () => {
  await select("POE2");
  await click(install());
  await click(button(".game-path-modal-footer .ghost"));
  expect(install()).toBeNull();
  await exited("POE2", "installed", 0);
  expect(install()).toBeNull();
  await exited("POE2", "missing", 1);
  expect(button(".game-path-game-label").textContent).toBe("POE2");
  expect(install().textContent).toContain("설치 재시도");
  await click(button(".game-path-modal-footer .ghost"));
  await click(button(".main-start__link"));
  await select("POE2");
  expect(banner()).toBeNull();
});

it("keeps a setup result with its own game while another game is selected", async () => {
  await select("POE2");
  await click(install());
  await select("POE1");
  await exited("POE2", "missing", 1);
  expect(button(".game-path-game-label").textContent).toBe("POE1");
  expect(banner()).toBeNull();
  expect(install().textContent).toContain("설치하기");
  await select("POE2");
  expect(banner().textContent).toContain("종료 코드 1");
});

it("does not overwrite an exit result that arrives before the setup reply", async () => {
  let reply!: (result: { ok: boolean }) => void;
  setup.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  await click(install());
  await exited("POE1", "missing", 1);
  await act(async () => reply({ ok: true }));
  expect(install().disabled).toBe(false);
  expect(install().textContent).toContain("설치 재시도");
});

it("does not offer a retry over paths that could not be rechecked", async () => {
  await click(install());
  const data = missing("Kakao Games", "POE1");
  data.registry.state = "read-failed";
  diagnose.mockResolvedValueOnce(data);
  await exited("POE1", "unknown", 1);
  expect(banner().textContent).toContain("설치 결과를 확인하지 못했습니다");
  expect(install()).toBeNull();
  expect(button(".game-path-action.retry").textContent).toContain("경로 다시 확인");
});

it("drops the previous install failure on game change and allows cancelling a retry", async () => {
  const open = vi.fn();
  vi.stubGlobal("open", open);
  setup.mockResolvedValueOnce({ ok: false, error: "설치 파일 저장 실패" })
    .mockResolvedValueOnce({ ok: false, error: "설치 파일 실행 실패" });
  await click(install());
  await select("POE2");
  expect(button(".game-path-error-banner")).toBeNull();
  expect(install().textContent).toContain("설치하기");
  await click(install());
  expect(setup).toHaveBeenLastCalledWith("Kakao Games", "POE2");
  expect(button(".game-path-error-banner").textContent).toContain("설치 파일 실행 실패");
  await click(button(".game-path-modal-footer .ghost"));
  expect(install()).toBeNull();
  expect(setup).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
});

it("rechecks the selected game on retry and never reinstalls over a newly detected client", async () => {
  await select("POE2");
  setup.mockResolvedValueOnce({ ok: false, busy: true });
  await click(install());
  diagnose.mockResolvedValueOnce(missing("Kakao Games", "POE1"));
  await click(install());
  expect(button(".game-path-error-banner").textContent).toContain("설치 경로를 확인하지 못했습니다");
  const installed = missing("Kakao Games", "POE2");
  Object.assign(installed.config, { path: "C:\\POE2", verification: "valid", state: "found" });
  diagnose.mockResolvedValueOnce(installed);
  await click(install());
  expect(diagnose).toHaveBeenLastCalledWith("Kakao Games", "POE2");
  expect(install().disabled).toBe(true);
  expect(install().textContent).toContain("설치 경로 확인됨");
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it.each([false, true])(
  "checks for a completed POE2 setup before installing after a canceled picker (prior busy response %s)",
  async (busy) => {
    await select("POE2");
    if (busy) {
      setup.mockResolvedValueOnce({ ok: false, busy: true });
      await click(install());
    }
    pick.mockResolvedValueOnce({ ok: false, canceled: true });
    await click(button(".game-path-manual-row button"));
    const installed = missing("Kakao Games", "POE2");
    Object.assign(installed.registry, {
      path: "C:\\POE2", verification: "valid", state: "found",
    });
    diagnose.mockResolvedValueOnce(installed);
    await click(install());
    expect(setup).toHaveBeenCalledTimes(busy ? 1 : 0);
    expect(install().textContent).toContain("설치 경로 확인됨");
    expect(install().disabled).toBe(true);
  },
);

it("allows switching back from POE2 to POE1 without losing the install action", async () => {
  await select("POE2");
  await select("POE1");
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE1");
});

it.each(["config", "registry", "both"])(
  "avoids installing again for a valid %s path",
  async (source) => {
    const data = missing("Kakao Games", "POE2");
    for (const key of ["config", "registry"] as const) {
      if (source === key || source === "both") {
        Object.assign(data[key], {
          verification: "valid",
          state: "found",
          path: "C:\\POE2",
        });
      }
    }
    diagnose.mockResolvedValueOnce(data);
    await select("POE2");
    expect(install().disabled).toBe(true);
    expect(install().textContent).toContain("설치 경로 확인됨");
    expect(banner().textContent).toContain("덮어쓰지 않도록");
    expect(banner().textContent?.includes("‘이 경로 사용’")).toBe(source !== "config");
    expect(banner().textContent?.includes("‘설정 경로 유지’")).toBe(source !== "registry");
    await click(install());
    expect(setup).not.toHaveBeenCalled();
    await select("POE1");
    expect(install().disabled).toBe(false);
  },
);

it("blocks a simultaneous install of the previous game while switching path contexts", async () => {
  await click(button(".game-path-game-select .game-path-context-trigger"));
  const nextGame = button(".game-path-game-select .game-path-context-item:not(.is-selected)");
  const oldInstall = install();
  await act(async () => {
    nextGame.click();
    oldInstall.click();
  });
  expect(setup).not.toHaveBeenCalled();
  expect(button(".game-path-game-label").textContent).toBe("POE2");
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it("does not open a stale manual path prompt while switching the main game", async () => {
  await click(button(".game-path-modal-footer .ghost"));
  const manual = button(".status-manual-path-button");
  const other = button('[aria-label="POE2 선택"]');
  await act(async () => {
    other.click();
    manual.click();
  });
  expect(document.querySelector(".game-path-modal-overlay")).toBeNull();
  await click(button(".status-manual-path-button"));
  expect(button(".game-path-game-label").textContent).toBe("POE2");
});

it("discards a POE1 conflict arriving while POE2 selection is being saved", async () => {
  const conflict = missing("Kakao Games", "POE1");
  conflict.hasPathConflict = true;
  Object.assign(conflict.config, { path: "C:\\POE1", verification: "valid" });
  let finishLookup!: () => void;
  diagnose.mockImplementationOnce(() => new Promise((resolve) => {
    finishLookup = () => resolve(conflict);
  }));
  await click(button(".game-path-modal-footer .ghost"));
  let finishSelection!: () => void;
  window.electronAPI.setConfig = () => new Promise((resolve) => {
    finishSelection = resolve;
  });
  await click(button('[aria-label="POE2 선택"]'));
  await act(async () => finishLookup());
  expect(button(".game-path-modal-overlay")).toBeNull();
  await act(async () => finishSelection());
  expect(button(".game-path-modal-overlay")).toBeNull();
  expect(diagnose).toHaveBeenLastCalledWith("Kakao Games", "POE2");
  await click(button(".main-start__link"));
  expect(button(".game-path-game-label").textContent).toBe("POE2");
});

it.each(["config", "registry"] as const)("offers recovery and selection instead of installation (%s)", async source => {
  const paths = missing("Kakao Games", "POE2");
  Object.assign(paths[source], {
    path: "C:\\POE2", state: "found", verification: "unknown", recoveryPending: true,
    error: "삭제 복구 폴더(.poe-remove-recovery)를 확인해 주세요.",
  });
  diagnose.mockResolvedValueOnce(paths);
  await select("POE2");
  expect(install()).toBeNull();
  expect(button(".game-path-modal").textContent).toContain(".poe-remove-recovery");
  expect(button(".game-path-manual-row button").disabled).toBe(false);
  expect(setup).not.toHaveBeenCalled();
  await click(button(".game-path-action.retry"));
  expect(install().disabled).toBe(false);
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it("rejects installation when recovery appeared after opening the dialog", async () => {
  const paths = missing("Kakao Games", "POE1");
  Object.assign(paths.config, {
    path: "C:\\POE1", state: "found", verification: "unknown", recoveryPending: true,
  });
  diagnose.mockResolvedValueOnce(paths);
  await click(install());
  expect(install()).toBeNull();
  expect(button(".game-path-modal").textContent).toContain("복구 필요");
  expect(setup).not.toHaveBeenCalled();
  await select("POE2");
  expect(install().disabled).toBe(false);
});

it.each(["config", "registry"] as const)(
  "retains a protected %s path when recovery is pending or unreadable", async (source) => {
    const paths = missing("Kakao Games", "POE2");
    const clear = vi.fn();
    window.electronAPI.clearGameInstallPath = clear;
    Object.assign(paths[source], {
      state: "found", path: "C:\\POE2", verification: "unknown", recoveryPending: true,
    });
    diagnose.mockResolvedValueOnce(paths);
    await select("POE2");
    expect(install()).toBeNull();
    const forget = button(".game-path-option .path-clear");
    expect(forget.disabled).toBe(true);
    await click(forget);
    const denied = structuredClone(paths);
    delete denied[source].recoveryPending;
    denied[source].recoveryCheckFailed = true;
    diagnose.mockResolvedValueOnce(denied);
    await click(button(".game-path-action.retry"));
    expect(button(".game-path-option .path-clear").disabled).toBe(true);
    expect(button(".game-path-modal").textContent).toContain("복구 폴더 확인 불가");
    expect(install()).toBeNull();
    expect(clear).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
    await select("POE1");
    expect(install().disabled).toBe(false);
  },
);

it.each(["read-failed", "context-unavailable", "unknown"])(
  "blocks an uncertain installation and refreshes home on user recheck (%s)", async (reason) => {
    const data = missing("Kakao Games", "POE1");
    if (reason === "read-failed") data.registry.state = reason;
    else if (reason === "context-unavailable") data.config.state = reason;
    else Object.assign(data.config, { path: "C:\\POE1", state: "found", verification: "unknown" });
    diagnose.mockResolvedValueOnce(data);
    await click(install());
    expect(install()).toBeNull();
    expect(setup).not.toHaveBeenCalled();
    expect(diagnose).toHaveBeenLastCalledWith("Kakao Games", "POE1");
    diagnose.mockClear().mockRejectedValueOnce(new Error("busy"));
    await click(button(".game-path-action.retry"));
    expect(diagnose).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE1", true);
    expect(install().disabled).toBe(true);

    const valid = missing("Kakao Games", "POE1");
    Object.assign(valid.config, { path: "C:\\POE1", state: "found", verification: "valid" });
    diagnose.mockResolvedValueOnce(valid);
    const status = vi.spyOn(window.electronAPI, "getGameStatus").mockResolvedValueOnce({
      gameId: "POE1", serviceId: "Kakao Games", status: "idle",
    });
    const retry = button(".game-path-action.retry");
    await act(async () => { retry.click(); retry.click(); });
    expect(diagnose).toHaveBeenCalledTimes(2);
    expect(diagnose).toHaveBeenLastCalledWith("Kakao Games", "POE1", true);
    expect(status).toHaveBeenCalledExactlyOnceWith("POE1", "Kakao Games");
    expect(install().textContent).toContain("설치 경로 확인됨");
    await click(button(".game-path-modal-footer .ghost"));
    expect(button(".main-start__link").textContent).toContain("게임 시작");
    expect(setup).not.toHaveBeenCalled();
  },
);

it("waits for the new selection before enabling the installer", async () => {
  let resolve!: (d: GameInstallPathDiagnostics) => void;
  diagnose.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await select("POE2");
  expect(install().disabled).toBe(true);
  await click(install());
  expect(setup).not.toHaveBeenCalled();
  await act(async () => resolve(missing("Kakao Games", "POE2")));
  expect(install().disabled).toBe(false);
});

it("does not launch on mismatched diagnostics or a rejected lookup", async () => {
  diagnose.mockResolvedValueOnce(missing("Kakao Games", "POE1"));
  await select("POE2");
  expect(install().disabled).toBe(true);
  diagnose.mockRejectedValueOnce(new Error("lookup failed"));
  await select("POE1");
  expect(install().disabled).toBe(true);
  await select("POE2");
  expect(install().disabled).toBe(false);
  expect(setup).not.toHaveBeenCalled();
});

it.each([
  ["POE1", "https://www.pathofexile.com/download"],
  ["POE2", "https://pathofexile2.com/download"],
] as const)("offers only an explicit manual download for GGG %s", async (game, url) => {
  const open = vi.fn();
  vi.stubGlobal("open", open);
  if (game === "POE2") await select(game);
  await click(button(".game-path-service-select .game-path-context-trigger"));
  await click(
    document
      .querySelector(".game-path-context-item img[alt='Grinding Gear Games']")!
      .closest("button")!,
  );
  expect(install().textContent).toContain("공식 다운로드 페이지 열기");
  expect(open).not.toHaveBeenCalled();
  await click(install());
  expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank");
  expect(setup).not.toHaveBeenCalled();
});

it("retries failed diagnostics on the selected game without closing the dialog", async () => {
  diagnose.mockRejectedValueOnce(new Error("lookup failed"));
  await select("POE2");
  expect(install().disabled).toBe(true);
  await click(button(".game-path-action.retry"));
  expect(diagnose).toHaveBeenLastCalledWith("Kakao Games", "POE2");
  expect(document.querySelector(".game-path-error-banner")).toBeNull();
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it("keeps the picker exclusive with install, close, and repeated controller actions", async () => {
  let done!: () => void;
  pick.mockImplementationOnce(() => new Promise((resolve) => {
    done = () => resolve({ ok: false, canceled: true });
  }));
  await select("POE2");
  const picker = button(".game-path-manual-row button");
  await act(async () => {
    picker.click();
    picker.click();
    install().click();
    button(".game-path-modal-footer .ghost").click();
  });
  expect(pick).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
  expect(setup).not.toHaveBeenCalled();
  expect(install().disabled).toBe(true);
  await act(async () => done());
  expect(install().disabled).toBe(false);
});

const removalButton = () => button(".game-remove-action");
const removalCancel = () => button(".game-removal-modal [data-gamepad-cancel]");
const removalNext = () => button(".game-removal-modal .primary");
const removalConfirm = () => button(".game-removal-modal .danger");

async function openRemoval(game: ActiveGame, service: ServiceChannel) {
  expect(removalButton()).toBeNull();
  await click(button(".game-path-modal-footer .ghost"));
  const preview = vi.fn<ElectronAPI["previewGameRemoval"]>(async () => ({
    ok: true, token: "preview-token", path: "C:\\Fixture\\" + game,
    fileCount: 1234, sizeBytes: 1.5 * 1024 ** 3,
  }));
  const remove = vi.fn<ElectronAPI["removeGame"]>(async () => ({ ok: true }));
  window.electronAPI.previewGameRemoval = preview;
  window.electronAPI.removeGame = remove;
  const installed = missing(service, game);
  Object.assign(installed.config, { path: "C:\\Fixture\\" + game, state: "found", verification: "valid" });
  if (game === "POE1" && service === "Kakao Games") diagnose.mockResolvedValueOnce(installed);
  await act(async () => { window.dispatchEvent(new CustomEvent("open-game-path-diagnostic-modal")); });
  if (service === "GGG") {
    expect(removalButton().disabled).toBe(true);
    if (game === "POE1") diagnose.mockResolvedValueOnce(installed);
    await click(button(".game-path-service-select .game-path-context-trigger"));
    await click(button(".game-path-service-select .game-path-context-item:not(.is-selected)"));
  }
  if (game === "POE2") {
    expect(removalButton().disabled).toBe(true);
    diagnose.mockResolvedValueOnce(installed);
    await select(game);
  }
  expect(removalButton().textContent).toContain(game);
  expect(removalButton().disabled).toBe(false);
  expect(preview).not.toHaveBeenCalled();
  return { preview, remove, installed };
}

it.each(["preview", "confirmation"])(
  "does not send follow-up requests after releasing the removal %s view", async (step) => {
    const { preview, remove } = await openRemoval("POE2", "Kakao Games");
    let finish!: () => void;
    if (step === "preview") {
      preview.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ ok: false, error: "경로 변경" });
      }));
    } else {
      remove.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }));
    }
    await click(removalButton());
    if (step === "confirmation") {
      await click(removalNext());
      await click(removalConfirm());
    }
    expect(remove).toHaveBeenCalledTimes(step === "confirmation" ? 1 : 0);
    const status = vi.spyOn(window.electronAPI, "getGameStatus");
    const config = vi.spyOn(window.electronAPI, "getConfig");
    diagnose.mockClear();
    await act(async () => root.render(null));
    await act(async () => finish());
    expect(status).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(diagnose).not.toHaveBeenCalled();
  },
);

it("reviews a selected GGG POE2 installation twice with Cancel focused at both stages", async () => {
  const { preview, remove } = await openRemoval("POE2", "GGG");
  await click(removalButton());
  expect(preview).toHaveBeenCalledExactlyOnceWith("GGG", "POE2");
  const details = button('[role="alertdialog"]').textContent;
  for (const label of ["GGG", "POE2", "C:\\Fixture\\POE2", "1,234개", "1.5 GiB", "복구할 수 없습니다", "POE1", "Proton"]) {
    expect(details).toContain(label);
  }
  expect(details).not.toContain("preview-token");
  expect(removalConfirm()).toBeNull();
  expect(document.activeElement).toBe(removalCancel());
  await click(removalCancel());
  await click(removalButton());
  await click(removalNext());
  expect(document.activeElement).toBe(removalCancel());
  expect(removalConfirm().textContent).toContain("POE2 영구 삭제");
  await click(removalCancel());
  expect(preview).toHaveBeenCalledTimes(2);
  expect(remove).not.toHaveBeenCalled();
  expect(button(".game-path-game-label").textContent).toBe("POE2");
});

it("discloses reservation cleanup and a retained shared pack at both confirmation steps", async () => {
  const { preview, remove } = await openRemoval("POE2", "Kakao Games");
  preview.mockResolvedValueOnce({ ok: true, token: "mixed", path: "D:\\POE2",
    fileCount: 1, sizeBytes: 1024, sharedPayloadKept: true });
  await click(removalButton());
  const details = () => button('[role="alertdialog"]').textContent;
  expect(details()).toContain("Content.ggpk");
  expect(details()).toContain("패치 예약");
  await click(removalNext());
  expect(details()).toContain("Content.ggpk");
  expect(details()).toContain("패치 예약");
  await click(removalCancel());
  expect(remove).not.toHaveBeenCalled();
});

it("blocks stale gamepad and touch actions during a game change or cancellation", async () => {
  const { preview, remove } = await openRemoval("POE1", "Kakao Games");
  await click(removalButton());
  await click(removalNext());
  const confirm = removalConfirm();
  await act(async () => { removalCancel().click(); confirm.click(); });
  expect(remove).not.toHaveBeenCalled();
  await click(button(".game-path-game-select .game-path-context-trigger"));
  const nextGame = button(".game-path-game-select .game-path-context-item:not(.is-selected)");
  const oldAction = removalButton();
  await act(async () => { nextGame.click(); oldAction.click(); });
  expect(preview).toHaveBeenCalledTimes(1);
  expect(removalButton().disabled).toBe(true);
  expect(removalButton().textContent).toContain("POE2");
});

it.each([
  ["POE1", "Kakao Games"], ["POE2", "Kakao Games"], ["POE1", "GGG"], ["POE2", "GGG"],
] as const)(
  "removes only %s on %s once and refreshes diagnostics, config and installation status",
  async (game, service) => {
    const { preview, remove } = await openRemoval(game, service);
    const action = removalButton();
    await act(async () => { action.click(); action.click(); });
    expect(preview).toHaveBeenCalledExactlyOnceWith(service, game);
    await click(removalNext());
    let finish!: () => void;
    remove.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true, folderKept: true });
    }));
    const status = vi.spyOn(window.electronAPI, "getGameStatus");
    const settings = vi.spyOn(window.electronAPI, "getConfig");
    diagnose.mockClear();
    const confirm = removalConfirm();
    await act(async () => { confirm.click(); confirm.click(); removalCancel().click(); });
    expect(remove).toHaveBeenCalledExactlyOnceWith(service, game, "preview-token");
    expect(removalCancel().disabled).toBe(true);
    expect(removalConfirm().disabled).toBe(true);
    await act(async () => finish());
    expect(settings).toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(game, service);
    expect(diagnose).toHaveBeenCalledExactlyOnceWith(service, game);
    expect(removalButton().disabled).toBe(true);
    expect(button(".game-path-error-banner").textContent).toContain("게임 파일을 삭제했습니다");
    expect(button('.game-path-error-banner[role="status"]').textContent).toContain("삭제 대상 외의 파일");
    expect(setup).not.toHaveBeenCalled();
  },
);

it.each(["moved", "unreadable"])("drops a stale verified path on a rejected preview (%s)", async (reason) => {
  const { preview, remove } = await openRemoval("POE1", "Kakao Games");
  const status = vi.spyOn(window.electronAPI, "getGameStatus");
  diagnose.mockClear();
  if (reason === "unreadable") diagnose.mockRejectedValueOnce(new Error("private path"));
  preview.mockResolvedValueOnce({ ok: false, error: "대상 변경" });
  await click(removalButton());
  expect(status).toHaveBeenCalledWith("POE1", "Kakao Games");
  expect(diagnose).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE1");
  expect(button('[role="alert"]').textContent).toContain("대상 변경");
  expect(button(".game-path-modal").textContent).not.toContain("확인됨");
  expect(button(".game-path-modal").textContent).not.toContain("private path");
  expect(removalButton().disabled).toBe(true);
  expect(remove).not.toHaveBeenCalled();
});

it("rejects an unsafe preview and discards a stale token after a failed removal", async () => {
  const { preview, remove, installed } = await openRemoval("POE1", "Kakao Games");
  // Keep the on-disk installation valid across both rejected previews.
  diagnose.mockResolvedValueOnce(installed).mockResolvedValueOnce(installed);
  preview.mockResolvedValueOnce({ ok: false, error: "설치 경로가 겹칩니다." })
    .mockRejectedValueOnce(new Error("private IPC details"));
  await click(removalButton());
  expect(button('[role="alert"]').textContent).toContain("설치 경로가 겹칩니다.");
  expect(removalNext()).toBeNull();
  await click(removalButton());
  expect(document.body.textContent).not.toContain("private IPC details");
  expect(remove).not.toHaveBeenCalled();
  await click(removalButton());
  await click(removalNext());
  remove.mockResolvedValueOnce({ ok: false, error: "삭제 대상이 변경되었습니다." });
  diagnose.mockResolvedValueOnce(installed);
  await click(removalConfirm());
  expect(button('[role="alert"]').textContent).toContain("삭제 대상이 변경되었습니다.");
  expect(removalConfirm()).toBeNull();
  await click(removalButton());
  expect(preview).toHaveBeenCalledTimes(4);
  expect(removalNext()).not.toBeNull();
  expect(remove).toHaveBeenCalledTimes(1);
});

it("compares the space needed by the selected game with each drive", async () => {
  expect(storage).toHaveBeenLastCalledWith("Kakao Games", "POE1");
  expect(storageText()).toContain("POE1 필요 여유 공간40 GB");
  expect(storageText()).toContain("내장 저장공간100 GB 사용 가능");
  expect(storageText()).not.toContain("부족");
  storage.mockResolvedValueOnce([
    { label: "내장 저장공간", availableBytes: 154.99e9 },
    { label: "SD 카드", availableBytes: 0 },
    { label: "외장", availableBytes: null },
    { label: "충분", availableBytes: 155e9 },
  ]);
  await select("POE2");
  expect(storage).toHaveBeenLastCalledWith("Kakao Games", "POE2");
  expect(storageText()).toContain("POE2 필요 여유 공간155 GB");
  expect(Array.from(document.querySelectorAll(".game-path-storage li"), (item) => item.textContent)).toEqual([
    "내장 저장공간154.9 GB 사용 가능 · 부족",
    "SD 카드0 GB 사용 가능 · 부족",
    "외장확인 불가",
    "충분155 GB 사용 가능",
  ]);
  expect(storageText()).toContain("달라질 수 있습니다");
  expect(storageText()).toContain("‘설치하기’로 열리는 설치 프로그램");
  expect(install().disabled).toBe(false);
});

it("refreshes storage for a service change and when the dialog is reopened", async () => {
  await click(button(".game-path-service-select .game-path-context-trigger"));
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>(".game-path-context-item"))
    .find((option) => option.querySelector('[alt="Grinding Gear Games"]'))!);
  expect(storage).toHaveBeenLastCalledWith("GGG", "POE1");
  expect(storageText()).toContain("브라우저에서 받은 설치 프로그램");
  const calls = storage.mock.calls.length;
  await click(button(".game-path-modal-footer .ghost"));
  expect(storageText()).toBeUndefined();
  await click(button(".main-start__link"));
  expect(storage).toHaveBeenCalledTimes(calls + 1);
});

it("refreshes storage after a path recheck and after setup exits", async () => {
  const blocked = missing("Kakao Games", "POE2");
  blocked.registry.state = "read-failed";
  diagnose.mockResolvedValueOnce(blocked);
  await select("POE2");
  expect(storageText()).toBeUndefined();
  storage.mockClear();
  await click(button(".game-path-action.retry"));
  expect(storage).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
  await click(install());
  storage.mockResolvedValueOnce([{ label: "내장 저장공간", availableBytes: 7e9 }]);
  await exited("POE2", "missing", 1);
  expect(storageText()).toContain("7 GB 사용 가능 · 부족");
});

it("discards a late storage reply from the previously selected game", async () => {
  let late!: (value: { label: string; availableBytes: number }[]) => void;
  storage.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
  await select("POE2");
  expect(storageText()).toContain("확인 중");
  expect(install().disabled).toBe(false);
  await select("POE1");
  await act(async () => late([{ label: "늦은 응답", availableBytes: 1 }]));
  expect(storageText()).toContain("100 GB 사용 가능");
  expect(storageText()).not.toContain("늦은 응답");
});

it("still installs when storage cannot be read", async () => {
  storage.mockRejectedValueOnce(new Error("C:\\PRIVATE"));
  await select("POE2");
  expect(storageText()).toContain("기기 여유 공간확인 불가");
  expect(document.body.textContent).not.toContain("PRIVATE");
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("Kakao Games", "POE2");
});

it("hides the install requirement once the game is found", async () => {
  diagnose.mockResolvedValueOnce(found("POE2"));
  await select("POE2");
  expect(install().textContent).toContain("설치 경로 확인됨");
  expect(storageText()).toBeUndefined();
});
