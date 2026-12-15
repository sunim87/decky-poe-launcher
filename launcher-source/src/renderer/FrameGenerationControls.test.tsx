import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../shared/config";
import type { AppConfig } from "../shared/types";
import App from "./App";
import { GameStateProvider } from "./contexts/GameStateContext";

let root: Root;
const setConfig = vi.fn<() => Promise<void>>();
const start = vi.fn();
const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const engine = (name: string) =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>(".frame-generation-btn"),
  ).find((el) => el.textContent?.startsWith(name))!;
const play = () => button(".main-start__link");
const radio = (value: string) =>
  document.querySelector<HTMLInputElement>(
    `input[name="frameGenerationMode"][value="${value}"]`,
  )!;
const click = (element: HTMLElement) => act(async () => element.click());

async function mount(
  game: AppConfig["activeGame"] = "POE2",
  serviceChannel: AppConfig["serviceChannel"] = "Kakao Games",
) {
  const config: AppConfig = {
    ...DEFAULT_CONFIG,
    serviceChannel,
    activeGame: game,
    frameGenerationMode: "off",
  };
  vi.stubGlobal(
    "electronAPI",
    new Proxy<Record<string, unknown>>(
      {
        isSteamDeck: async () => true,
        getConfig: async (key?: keyof AppConfig) =>
          key ? config[key] : config,
        setConfig,
        triggerGameStart: start,
        getGameStatus: async (gameId: string, serviceId: string) => ({
          gameId,
          serviceId,
          status: "idle",
        }),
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
  await act(async () =>
    root.render(
      <GameStateProvider>
        <App />
      </GameStateProvider>,
    ),
  );
  setConfig.mockClear();
}

async function openPerformance() {
  await click(button(".settings-button"));
  await click(
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(".sidebar-item"),
    ).find((el) => el.textContent?.includes("성능"))!,
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  setConfig.mockReset().mockResolvedValue(undefined);
  start.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each(["POE1", "POE2"] as const)(
  "%s holds game start and other toggles during MAKO setup and retains gamepad focus",
  async (game) => {
    await mount(game);
    let finish!: () => void;
    setConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const mako = engine("MAKO");
    expect(mako.title).toContain(game);
    expect(mako.title).toContain("DirectX 12");
    mako.focus();
    await click(mako);
    expect(play().disabled).toBe(true);
    expect(play().textContent).toContain("DirectX 12");
    if (game === "POE2") {
      expect(engine("FSR").disabled).toBe(true);
    } else {
      expect(engine("FSR")).toBeUndefined();
      const mute = button('button[title^="게임 음향"]');
      expect(mute.getAttribute("aria-disabled")).toBe("true");
      await click(mute);
    }
    await click(play());
    await click(engine("LSFG"));
    await click(mako);
    expect(start).not.toHaveBeenCalled();
    expect(setConfig).toHaveBeenCalledExactlyOnceWith(
      "frameGenerationMode",
      "mako",
    );
    await act(async () => finish());
    expect(document.activeElement).toBe(mako);
    expect(mako.textContent).toContain("ON");
    expect(play().disabled).toBe(false);
    await click(engine("LSFG"));
    expect(mako.textContent).toContain("OFF");
    expect(engine("LSFG").textContent).toContain("ON");
  },
);

it("leaves MAKO off on failure and prevents changes during FSR installation", async () => {
  await mount();
  setConfig.mockRejectedValueOnce(new Error("INI 쓰기 실패"));
  await click(engine("MAKO"));
  expect(engine("MAKO").textContent).toContain("OFF");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "INI 쓰기 실패",
  );
  let finish!: () => void;
  setConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click(engine("FSR"));
  expect(play().textContent).toContain("FSR 설치·제거 중");
  await click(engine("MAKO"));
  expect(setConfig).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(play().disabled).toBe(false);
  expect(engine("FSR").textContent).toContain("ON");
});

it("does not promise a renderer change for GGG", async () => {
  await mount("POE1", "GGG");
  expect(engine("MAKO").title).not.toContain("DirectX");
  await click(engine("MAKO"));
  expect(engine("MAKO").textContent).toContain("ON");
});

it.each(["POE1", "POE2"] as const)(
  "%s keeps the previous radio selection after a failed renderer change",
  async (game) => {
    await mount(game);
    await openPerformance();
    expect(document.body.textContent).toContain("카카오 POE1·POE2에서 MAKO");
    setConfig.mockRejectedValueOnce(new Error("설정 저장 실패"));
    await click(radio("mako"));
    expect(radio("off").checked).toBe(true);
    expect(
      document.querySelector(".shared-toast.error")?.textContent,
    ).toContain("설정 저장 실패");
    await click(radio("mako"));
    expect(radio("mako").checked).toBe(true);
    expect(engine("MAKO").textContent).toContain("ON");
  },
);

it.each(["POE1", "POE2"] as const)(
  "%s keeps the settings lock after the performance modal closes",
  async (game) => {
    await mount(game);
    await openPerformance();
    let finish!: () => void;
    setConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await click(radio("mako"));
    expect(radio("lsfg").disabled).toBe(true);
    await click(button(".settings-close-btn-inline"));
    expect(play().disabled).toBe(true);
    await click(play());
    expect(start).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(play().disabled).toBe(false);
    expect(engine("MAKO").textContent).toContain("ON");
  },
);
