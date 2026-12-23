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
  expect(install()).toBeNull();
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
  expect(install()).toBeNull();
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
  expect(install()).toBeNull();
  expect(open).not.toHaveBeenCalled();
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
