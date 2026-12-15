import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../shared/config";
import type {
  ActiveGame,
  GameInstallPathDiagnostics,
  ServiceChannel,
} from "../shared/types";
import App from "./App";
import { GameStateProvider } from "./contexts/GameStateContext";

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
const setup = vi.fn(async () => ({ ok: true }));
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

it("passes the selected service and game together", async () => {
  await select("POE2");
  await click(button(".game-path-service-select .game-path-context-trigger"));
  await click(
    document
      .querySelector(".game-path-context-item img[alt='Grinding Gear Games']")!
      .closest("button")!,
  );
  await click(install());
  expect(setup).toHaveBeenCalledExactlyOnceWith("GGG", "POE2");
});
