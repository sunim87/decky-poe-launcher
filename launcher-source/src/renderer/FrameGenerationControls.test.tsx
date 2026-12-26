import { marked } from "marked";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { DEFAULT_CONFIG } from "../shared/config";
import { GameStateProvider } from "./contexts/GameStateContext";

import type { AppConfig, GameStatusState, PatchProgress } from "../shared/types";

let root: Root;
let updateStatus: (status: GameStatusState) => void;
const setConfig = vi.fn<() => Promise<void>>();
const start = vi.fn();
const validateAccount = vi.fn();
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
  initialStatus?: Promise<GameStatusState>,
  apiOverrides: Record<string, unknown> = {},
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
        triggerAccountValidation: validateAccount,
        onGameStatusUpdate: (cb: typeof updateStatus) => {
          updateStatus = cb;
          return () => {};
        },
        getGameStatus: async (gameId: string, serviceId: string) =>
          initialStatus ?? {
            gameId,
            serviceId,
            status: "idle",
          },
        getNews: async () => [],
        getNewsCache: async () => [],
        font: {
          onFontUpdated: () => () => {},
          onDownloadProgress: () => () => {},
        },
        remoteVersion: { resolve: async () => null, onUpdated: () => () => {} },
        ...apiOverrides,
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
  validateAccount.mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("restores a foreground update on a new renderer without reopening a silent check", async () => {
  let report!: (status: { state: string; isSilent?: boolean; version?: string; progress?: number }) => void;
  await mount("POE2", "Kakao Games", undefined, {
    onUpdateStatusChange: (callback: typeof report) => {
      report = callback;
      return () => {};
    },
  });
  await act(async () => report({ state: "downloaded", version: "new", isSilent: true }));
  expect(document.querySelector(".update-modal-overlay")).toBeNull();
  await act(async () => report({ state: "downloading", progress: 55, isSilent: false }));
  expect(document.querySelector(".update-progress-text")?.textContent).toBe("55%");
  await act(async () => report({ state: "idle" }));
  expect(document.querySelector(".update-modal-overlay")).toBeNull();
  await act(async () => report({ state: "downloaded", version: "new", isSilent: false }));
  expect(button(".btn-update-primary")?.textContent).toContain("재시작");
  await click(button(".btn-update-secondary"));
  expect(document.querySelector(".update-modal-overlay")).toBeNull();
});

it("keeps a dismissed update error accessible and can retry without restarting Steam", async () => {
  let report!: (status: { state: string; isSilent?: boolean; message?: string }) => void;
  const downloadUpdate = vi.fn();
  await mount("POE2", "Kakao Games", undefined, {
    downloadUpdate,
    onUpdateStatusChange: (callback: typeof report) => { report = callback; return () => {}; },
  });
  await act(async () => report({ state: "downloading", isSilent: false }));
  await act(async () => report({ state: "error", message: "저장 공간이 부족합니다." }));
  await click(button(".btn-update-secondary"));
  expect(button(".update-btn")?.title).toContain("다시");
  await click(button(".update-btn"));
  expect(button(".update-message").textContent).toContain("저장 공간");
  await click(button(".btn-update-primary"));
  expect(downloadUpdate).toHaveBeenCalledOnce();
  await act(async () => report({ state: "idle" }));
  expect(button(".update-btn")).toBeNull();
});

it.each([true, false])("only offers a separate Windows installer outside Proton (portable %s)", async (portable) => {
  let report!: (status: { state: string; version: string }) => void;
  const installUpdate = vi.fn();
  await mount("POE2", "Kakao Games", undefined, {
    isSteamDeck: async () => portable,
    installUpdate,
    onUpdateStatusChange: (callback: typeof report) => { report = callback; return () => {}; },
  });
  await act(async () => report({ state: "downloaded", version: "new" }));
  expect(Boolean(button(".btn-update-manual"))).toBe(!portable);
  await click(button(".btn-update-primary"));
  expect(installUpdate).toHaveBeenCalledExactlyOnceWith(true);
});

it("focuses channel options for controller navigation and handles B/Escape without selecting", async () => {
  await mount();
  const trigger = button(".custom-dropdown-trigger");
  expect(trigger.tabIndex).toBe(0);
  await click(trigger);
  const selected = button(".custom-dropdown-item.selected");
  expect(document.activeElement).toBe(selected);
  await act(async () => {
    selected.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
  });
  expect(document.querySelector(".custom-dropdown-list")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(setConfig).not.toHaveBeenCalled();
});

it("does not start first-run checks before reading a returning user's config", async () => {
  const uac = vi.fn(async () => false);
  let resolve!: (config: AppConfig) => void;
  const pending = new Promise<AppConfig>((done) => { resolve = done; });
  await mount("POE2", "Kakao Games", undefined, {
    isUACBypassEnabled: uac,
    getConfig: (key?: keyof AppConfig) => key ? Promise.resolve(DEFAULT_CONFIG[key]) : pending,
  });
  expect(button(".onboarding-modal-overlay")).toBeNull();
  await act(async () => resolve({ ...DEFAULT_CONFIG, showOnboarding: false }));
  expect(button(".onboarding-modal-overlay")).toBeNull();
  expect(uac).not.toHaveBeenCalled();
});

it("retries a failed initial load without launching a default game", async () => {
  const splash = document.body.appendChild(document.createElement("div"));
  splash.id = "launcher-splash";
  let fail = true;
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => {
      if (key) return DEFAULT_CONFIG[key];
      if (fail) throw new Error("설정 오류");
      return { ...DEFAULT_CONFIG, activeGame: "POE2", showOnboarding: false };
    },
  });
  expect(play().textContent).toContain("설정 다시 읽기");
  expect(splash.isConnected).toBe(false);
  fail = false;
  await click(play());
  expect(start).not.toHaveBeenCalled();
  expect(document.querySelector(".graphics-error")).toBeNull();
  await click(play());
  expect(start).toHaveBeenCalledWith({ gameId: "POE2", serviceId: "Kakao Games" });
});

it("reveals the cached launcher when theme lookup fails", async () => {
  const splash = document.body.appendChild(document.createElement("div"));
  splash.id = "launcher-splash";
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await mount("POE2", "Kakao Games", undefined, {
      getActiveTheme: async () => { throw new Error("fixture"); },
    });
    expect(splash.isConnected).toBe(false);
    expect(play().disabled).toBe(false);
  } finally {
    warn.mockRestore();
  }
});

it("unblocks startup during a slow theme read and ignores an obsolete result after sync", async () => {
  vi.useFakeTimers();
  const splash = document.body.appendChild(document.createElement("div"));
  splash.id = "launcher-splash";
  let refreshed!: () => void;
  let finish!: (theme: unknown) => void;
  const pending = new Promise((done) => { finish = done; });
  const getFileHash = vi.fn(async () => null);
  const getActiveTheme = vi.fn()
    .mockResolvedValueOnce(null)
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ assets: { background: "latest.png" } });
  await mount("POE2", "Kakao Games", undefined, {
    onThemeSynced: (callback: () => void) => {
      refreshed = callback;
      return () => {};
    },
    getActiveTheme,
    getFileHash,
  });
  expect(getActiveTheme).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(2600));
  expect(splash.isConnected).toBe(false);
  expect(play().disabled).toBe(false);
  await act(async () => refreshed());
  expect(getFileHash).toHaveBeenCalledWith("latest.png");
  await act(async () => finish({ assets: { background: "old.png" } }));
  expect(getFileHash).not.toHaveBeenCalledWith("old.png");
});

it("fetches the saved game's news once even when it differs from startup defaults", async () => {
  vi.useFakeTimers();
  const game = DEFAULT_CONFIG.activeGame === "POE1" ? "POE2" : "POE1";
  const getNews = vi.fn(async () => []);
  await mount(game, "Kakao Games", undefined, { getNews });
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(getNews).toHaveBeenCalledWith(game, "Kakao Games", "notice");
  expect(getNews).toHaveBeenCalledWith(game, "Kakao Games", "patch-notes");
  expect(getNews).toHaveBeenCalledTimes(3); // two forum sections and one developer feed
});

it("keeps live news available when reading the cache or last refresh time fails", async () => {
  const unavailable = async () => { throw new Error("read failed"); };
  const getNews = vi.fn(async (_game: string, _service: string, category: string) => [
    { id: category, title: `live-${category}`, type: category, date: "", link: "" },
  ]);
  await mount("POE2", "GGG", undefined, {
    getNewsCache: unavailable, getNewsLastUpdatedAt: unavailable, getNews,
  });
  expect(document.querySelector(".news-dashboard-loading-overlay")).toBeNull();
  expect(document.body.textContent).toContain("live-notice");
  expect(document.body.textContent).toContain("live-patch-notes");
  expect(document.body.textContent).toContain("live-dev-notice");
});

it("does not fetch a default forum while waiting for the saved service", async () => {
  vi.useFakeTimers();
  const getNews = vi.fn(async () => []);
  let finish!: (config: AppConfig) => void;
  const config = new Promise<AppConfig>((resolve) => { finish = resolve; });
  await mount("POE2", "GGG", undefined, {
    getNews, getConfig: (key?: keyof AppConfig) => key ? Promise.resolve(DEFAULT_CONFIG[key]) : config,
  });
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(getNews).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ...DEFAULT_CONFIG, activeGame: "POE2", serviceChannel: "GGG" }));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(getNews).toHaveBeenCalledWith("POE2", "GGG", "notice");
  expect(getNews).toHaveBeenCalledTimes(3);
});

it("keeps the saved news mode after a failed write and lets the user retry", async () => {
  await mount();
  const inline = button('[aria-label="목록에서 펼치기"]');
  const modal = button('[aria-label="팝업으로 열기"]');
  let fail!: (reason: Error) => void;
  setConfig.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  await act(async () => { modal.click(); modal.click(); });
  expect(setConfig).toHaveBeenCalledExactlyOnceWith("newsOpenMode", "modal");
  expect(inline.getAttribute("aria-pressed")).toBe("true");
  await act(async () => fail(new Error("fixture")));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("게시글");
  expect(inline.getAttribute("aria-pressed")).toBe("true");
  await click(modal);
  expect(modal.getAttribute("aria-pressed")).toBe("true");
  expect(setConfig).toHaveBeenCalledTimes(2);
});

it("restores the saved detection mode on IPC rejection and allows retry", async () => {
  await mount();
  await openPerformance();
  const mode = (value: string) => document.querySelector<HTMLInputElement>(
    `input[name="processWatchMode"][value="${value}"]`,
  )!;
  setConfig.mockRejectedValueOnce(new Error("fixture"));
  await click(mode("always-on"));
  expect(mode("resource-saving").checked).toBe(true);
  expect(document.querySelector(".shared-toast.error")?.textContent).toContain("저장");
  await click(mode("always-on"));
  expect(mode("always-on").checked).toBe(true);
  expect(setConfig).toHaveBeenCalledTimes(2);
});

it("blocks overlapping gamepad and touch edits until the multiplier save finishes", async () => {
  await mount();
  await openPerformance();
  const multiplier = (value: string) => document.querySelector<HTMLInputElement>(
    `input[name="lsfgMultiplier"][value="${value}"]`,
  )!;
  let finish!: () => void;
  setConfig.mockImplementationOnce(() => new Promise<void>((done) => { finish = done; }));
  await click(multiplier("3"));
  await click(multiplier("4"));
  expect(setConfig).toHaveBeenCalledExactlyOnceWith("lsfgMultiplier", "3");
  await act(async () => finish());
  expect(multiplier("3").checked).toBe(true);
  await click(multiplier("4"));
  expect(multiplier("4").checked).toBe(true);
});

it("does not undo a saved mode if only its optional warning lookup fails", async () => {
  let fail = false;
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => {
      if (fail && key === "autoLaunch") throw new Error("fixture");
      return key ? DEFAULT_CONFIG[key] : DEFAULT_CONFIG;
    },
  });
  await openPerformance();
  fail = true;
  const mode = document.querySelector<HTMLInputElement>(
    'input[name="processWatchMode"][value="always-on"]',
  )!;
  await click(mode);
  expect(mode.checked).toBe(true);
  expect(document.body.textContent).toContain("설정은 저장됐지만");
});

const remotePatch = (version: string, fetchedAt: number) => ({
  gameId: "POE2" as const, version, fetchedAt,
  webRoot: "https://primary/patch/" + version + "/",
});
const repairLabel = () => Array.from(document.querySelectorAll(".support-link"))
  .find((link) => link.textContent?.includes("강제 복구"))?.textContent;

it("shows POE2 repair information while POE1 is still pending", async () => {
  await mount("POE2", "Kakao Games", undefined, {
    remoteVersion: {
      resolve: async (game: string) => game === "POE1" ? new Promise(() => {}) : remotePatch("4.5.6", 1),
      onUpdated: () => () => {},
    },
  });
  expect(repairLabel()).toContain("4.5.6");
});

it("still shows the POE2 version after POE1 IPC rejects", async () => {
  await mount("POE2", "Kakao Games", undefined, {
    remoteVersion: {
      resolve: async (game: string) => {
        if (game === "POE1") throw new Error("IPC unavailable");
        return remotePatch("4.5.6", 1);
      },
      onUpdated: () => () => {},
    },
  });
  expect(repairLabel()).toContain("4.5.6");
});

it("keeps the newer focus refresh when the initial reply arrives late", async () => {
  type Entry = ReturnType<typeof remotePatch>;
  let push!: (entry: Entry) => void;
  let finish!: (entry: Entry) => void;
  const pending = new Promise<Entry>((resolve) => { finish = resolve; });
  await mount("POE2", "Kakao Games", undefined, {
    remoteVersion: {
      resolve: async (game: string) => game === "POE2" ? pending : null,
      onUpdated: (callback: typeof push) => { push = callback; return () => {}; },
    },
  });
  await act(async () => push(remotePatch("4.5.7", 2)));
  await act(async () => finish(remotePatch("4.5.6", 1)));
  expect(repairLabel()).toContain("4.5.7");
});

it("keeps the repair version aligned with game and channel when IPC reads still return the old selection", async () => {
  const snapshot: AppConfig = {
    ...DEFAULT_CONFIG,
    activeGame: "POE2",
    showOnboarding: false,
    knownGameVersions: {
      "POE2_Kakao Games": { version: "2.0", webRoot: "poe2", timestamp: 1 },
      "POE1_Kakao Games": { version: "1.1", webRoot: "poe1", timestamp: 2 },
      POE1_GGG: { version: "1.2", webRoot: "poe1-ggg", timestamp: 3 },
    },
  };
  const getConfig = async (key?: keyof AppConfig) => key ? snapshot[key] : snapshot;
  await mount("POE2", "Kakao Games", undefined, { getConfig });
  const repair = () => Array.from(document.querySelectorAll(".support-link"))
    .find((link) => link.textContent?.includes("강제 복구"))!;
  expect(repair().textContent).toContain("2.0");
  await click(button('[aria-label="POE1 선택"]'));
  expect(repair().textContent).toContain("1.1");
  await click(button(".custom-dropdown-trigger"));
  await click(button(".custom-dropdown-item:not(.selected)"));
  expect(repair().textContent).toContain("1.2");
});

it("keeps a malformed manual repair revision out of IPC and submits a trimmed correction", async () => {
  const triggerForceRepair = vi.fn().mockResolvedValue(true);
  const snapshot: AppConfig = {
    ...DEFAULT_CONFIG,
    activeGame: "POE2",
    showOnboarding: false,
    knownGameVersions: {
      "POE2_Kakao Games": { version: "1.2.3", webRoot: "https://primary/patch/1.2.3/", timestamp: 1 },
    },
  };
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => key ? snapshot[key] : snapshot,
    triggerForceRepair,
  });
  await click(Array.from(document.querySelectorAll<HTMLElement>(".support-link"))
    .find((link) => link.textContent?.includes("강제 복구"))!);
  const input = document.querySelector<HTMLInputElement>(".forced-repair-overlay input")!;
  const change = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await change("1..2");
  await click(button(".forced-actions .btn-repair"));
  expect(triggerForceRepair).not.toHaveBeenCalled();
  expect(input.getAttribute("aria-invalid")).toBe("true");
  await change(" 1.2.4 ");
  await click(button(".forced-actions .btn-repair"));
  expect(triggerForceRepair).toHaveBeenCalledWith("Kakao Games", "POE2", "1.2.4", undefined);
});

it("waits for the selected installation status and retries an unsuccessful check", async () => {
  let finish!: (status: GameStatusState) => void;
  const pending = new Promise<GameStatusState>((done) => { finish = done; });
  const status = vi.fn().mockRejectedValueOnce(new Error("fixture")).mockResolvedValueOnce(pending);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await mount("POE2", "Kakao Games", undefined, { getGameStatus: status });
  } finally {
    warn.mockRestore();
  }
  expect(play().textContent).toContain("상태 다시 확인");
  await click(play());
  expect(play().disabled).toBe(true);
  await click(play());
  expect(start).not.toHaveBeenCalled();
  await act(async () => finish({ gameId: "POE2", serviceId: "Kakao Games", status: "uninstalled" }));
  expect(play().textContent).toContain("설치하기");
  expect(play().disabled).toBe(false);
});

it("does not launch a cached idle game after reselecting it and failing the new check", async () => {
  const status = vi.fn(async (gameId: string, serviceId: string) => ({
    gameId, serviceId, status: "idle",
  }));
  await mount("POE2", "Kakao Games", undefined, { getGameStatus: status });
  await click(button('[aria-label="POE1 선택"]'));
  status.mockRejectedValueOnce(new Error("fixture"));
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await click(button('[aria-label="POE2 선택"]'));
  } finally {
    warn.mockRestore();
  }
  expect(play().textContent).toContain("상태 다시 확인");
  await click(play());
  expect(start).not.toHaveBeenCalled();
  await click(play());
  expect(start).toHaveBeenCalledExactlyOnceWith({ gameId: "POE2", serviceId: "Kakao Games" });
});

it("waits for a fresh status when switching back before the previous game's check finishes", async () => {
  const pending = new Promise<GameStatusState>(() => {});
  const status = vi.fn().mockResolvedValueOnce({
    gameId: "POE2", serviceId: "Kakao Games", status: "idle",
  }).mockReturnValue(pending);
  await mount("POE2", "Kakao Games", undefined, { getGameStatus: status });
  await click(button('[aria-label="POE1 선택"]'));
  await click(button('[aria-label="POE2 선택"]'));
  expect(play().disabled).toBe(true);
  await click(play());
  expect(start).not.toHaveBeenCalled();
});

it("keeps the reservation clock asleep until its modal opens and stops it on close", async () => {
  vi.useFakeTimers();
  let show!: () => void;
  const timer = vi.spyOn(globalThis, "setInterval");
  const stop = vi.spyOn(globalThis, "clearInterval");
  try {
    await mount("POE2", "Kakao Games", undefined, {
      onShowPatchReservationModal: (cb: typeof show) => { show = cb; return () => {}; },
    });
    const clock = () => timer.mock.calls.findIndex(([, delay]) => delay === 30000);
    expect(clock()).toBe(-1);
    await act(async () => show());
    expect(clock()).not.toBe(-1);
    await click(button(".patch-reservation-modal-overlay .btn-close-icon"));
    expect(stop).toHaveBeenCalledWith(timer.mock.results[clock()].value);
  } finally {
    timer.mockRestore();
    stop.mockRestore();
  }
});

it("lets the controller choose a reservation game, cancel just its time menu and reject elapsed times", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 3, 12, 15, 58));
  let show!: () => void;
  const add = vi.fn();
  const snapshot: AppConfig = { ...DEFAULT_CONFIG, activeGame: "POE2", skipDaumGameStarterUac: true };
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => key ? snapshot[key] : snapshot,
    onShowPatchReservationModal: (cb: typeof show) => { show = cb; return () => {}; },
    triggerPatchReservation: add,
  });
  await act(async () => show());
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const scope = ".patch-reservation-modal-overlay";
  const [service, game] = document.querySelectorAll<HTMLElement>(scope + " .custom-dropdown-trigger");
  expect(service.tabIndex).toBe(0);
  expect(game.tabIndex).toBe(0);
  await click(game);
  expect(document.activeElement).toBe(button(scope + " .custom-dropdown-item.selected"));
  await click(button(scope + " .custom-dropdown-item:not(.selected)"));
  expect(game.textContent).toContain("Exile 1");
  const minute = Array.from(document.querySelectorAll<HTMLElement>(".time-select-trigger")).at(-1)!;
  await click(minute);
  const current = button(".time-select-item.selected");
  expect(document.activeElement).toBe(current);
  await act(async () => {
    current.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(document.querySelector(".time-select-list")).toBeNull();
  expect(document.activeElement).toBe(minute);
  await click(minute);
  await click(button(".time-select-item:not(.selected)"));
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  await click(button(".btn-add-reservation"));
  expect(add).not.toHaveBeenCalled();
});

it.each([
  [".btn-add-reservation", "추가"],
  [".btn-delete", "삭제"],
])("waits for reservation %s to save, blocks repeat input and lets a failed write retry", async (selector, action) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 3, 12, 15));
  let show!: () => void;
  let reject!: (error: Error) => void;
  const write = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
    .mockResolvedValue(undefined);
  const other = vi.fn();
  const snapshot: AppConfig = {
    ...DEFAULT_CONFIG,
    activeGame: "POE2",
    skipDaumGameStarterUac: true,
    patchReservations: [{
      id: "existing", gameId: "POE1", serviceId: "Kakao Games",
      targetTime: new Date(2026, 8, 3, 14, 0).toISOString(), createdAt: new Date().toISOString(),
    }],
  };
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => key ? snapshot[key] : snapshot,
    onShowPatchReservationModal: (cb: typeof show) => { show = cb; return () => {}; },
    triggerPatchReservation: action === "추가" ? write : other,
    deletePatchReservation: action === "삭제" ? write : other,
  });
  await act(async () => show());
  await act(async () => vi.advanceTimersByTimeAsync(1));
  await click(Array.from(document.querySelectorAll<HTMLElement>(".time-select-trigger")).at(-1)!);
  await click(button(".time-select-item:not(.selected)"));
  const overlay = ".patch-reservation-modal-overlay";
  const control = button(overlay + " " + selector);
  const toast = () => document.querySelector(overlay + " .shared-toast.visible")?.textContent;
  await act(async () => { control.click(); control.click(); });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(action === "추가" ? expect.objectContaining({
    gameId: "POE2", targetTime: new Date(2026, 8, 3, 12, 16).toISOString(),
  }) : "existing");
  expect(toast()).toBeUndefined();
  expect(control.disabled).toBe(true);
  await click(button(overlay + (action === "추가" ? " .btn-delete" : " .btn-add-reservation")));
  expect(other).not.toHaveBeenCalled();
  await click(button(overlay + " .btn-close-icon"));
  await click(button(overlay));
  expect(control.isConnected).toBe(true);
  await act(async () => reject(new Error("private path")));
  expect(toast()).toContain(action + "하지 못했습니다");
  expect(toast()).not.toContain("private path");
  expect(control.disabled).toBe(false);
  await click(control);
  expect(write).toHaveBeenCalledTimes(2);
  expect(toast()).toContain(action + "되었습니다");
  await click(button(overlay + " .btn-confirm"));
  expect(document.querySelector(overlay)).toBeNull();
});

it.each([".btn-silent-toggle", ".terminate-checkbox-wrapper input"])(
  "only confirms the reservation preference %s after saving and permits retry after a failure",
  async (selector) => {
    let show!: () => void;
    await mount("POE2", "Kakao Games", undefined, {
      onShowPatchReservationModal: (cb: typeof show) => { show = cb; return () => {}; },
    });
    await act(async () => show());
    let finish!: () => void;
    setConfig.mockImplementationOnce(() => new Promise<void>((done) => { finish = done; }));
    const control = button(selector);
    await act(async () => { control.click(); control.click(); });
    expect(setConfig).toHaveBeenCalledTimes(1);
    expect(control.disabled).toBe(true);
    expect(document.querySelector(".shared-toast.visible")).toBeNull();
    await act(async () => finish());
    expect(control.disabled).toBe(false);
    expect(document.querySelector(".shared-toast.visible")?.textContent).toContain("패치");
    setConfig.mockRejectedValueOnce(new Error("fixture"));
    await click(control);
    expect(document.querySelector(".shared-toast.visible")?.textContent).toContain("저장하지 못했습니다");
    expect(control.disabled).toBe(false);
    await click(control);
    expect(setConfig).toHaveBeenCalledTimes(3);
  },
);

it("reuses the markdown renderer on repeated patch notes without changing external link handling", async () => {
  vi.useFakeTimers();
  const install = vi.spyOn(marked, "use");
  try {
    await mount("POE2", "Kakao Games", undefined, {
      getAllChangelogs: async () => [{ body: "[릴리스](https://example.org/release)", date: "2026-01-01", version: "1.0" }],
    });
    const notes = Array.from(document.querySelectorAll<HTMLElement>(".support-link"))
      .find((link) => link.textContent?.includes("패치 노트"))!;
    for (let i = 0; i < 2; i++) {
      await click(notes);
      const link = document.querySelector<HTMLAnchorElement>(".changelog-markdown-body a");
      expect(link?.target).toBe("_blank");
      expect(link?.rel).toContain("noopener");
      await click(button(".changelog-close-x"));
      await act(async () => vi.advanceTimersByTimeAsync(350));
    }
    expect(install).not.toHaveBeenCalled();
  } finally {
    install.mockRestore();
  }
});

it("opens patch notes once, lets the user cancel a slow read, and ignores late replies", async () => {
  vi.useFakeTimers();
  let finish!: (items: unknown[]) => void;
  const getAllChangelogs = vi.fn()
    .mockImplementationOnce(() => new Promise((done) => { finish = done; }))
    .mockRejectedValueOnce(new Error("fixture"))
    .mockResolvedValueOnce([{ body: "수정 내역", date: "2026-01-01", version: "1.0" }]);
  await mount("POE2", "Kakao Games", undefined, { getAllChangelogs });
  const notes = Array.from(document.querySelectorAll<HTMLElement>(".support-link"))
    .find((link) => link.textContent?.includes("패치 노트"))!;
  await act(async () => { notes.click(); notes.click(); });
  expect(getAllChangelogs).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".changelog-modal")?.textContent).toContain("불러오는 중");
  await click(button(".changelog-close-x"));
  await act(async () => vi.advanceTimersByTimeAsync(350));
  await act(async () => finish([]));
  expect(document.querySelector(".changelog-modal")).toBeNull();
  await click(notes);
  expect(document.querySelector(".changelog-modal")?.textContent).toContain("다시 시도");
  await click(button(".changelog-modal .changelog-retry"));
  expect(document.querySelector(".changelog-modal")?.textContent).toContain("수정 내역");
  expect(getAllChangelogs).toHaveBeenCalledTimes(3);
});

it("does not start another repair or launch until the repair request settles", async () => {
  let finish!: (result: boolean) => void;
  const triggerForceRepair = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
  const snapshot: AppConfig = {
    ...DEFAULT_CONFIG, activeGame: "POE2", showOnboarding: false,
    knownGameVersions: {
      "POE2_Kakao Games": { version: "1.2.3", webRoot: "https://primary/patch/1.2.3/", timestamp: 1 },
    },
  };
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => key ? snapshot[key] : snapshot,
    triggerForceRepair,
  });
  await click(Array.from(document.querySelectorAll<HTMLElement>(".support-link"))
    .find((link) => link.textContent?.includes("강제 복구"))!);
  const repair = button(".forced-actions .btn-repair");
  await act(async () => { repair.click(); repair.click(); play().click(); });
  expect(triggerForceRepair).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(repair.disabled).toBe(true);
  expect(play().disabled).toBe(true);
  await act(async () => finish(false));
  expect(document.querySelector(".patch-fix-modal-overlay")?.textContent).toContain("복구를 시작하지 못했습니다");
  await click(button(".patch-actions .btn-confirm"));
  expect(play().disabled).toBe(false);
});

it("dismisses the starter prompt without changing its setting, and still allows an explicit decline", async () => {
  let show!: () => void;
  const decline = vi.fn(async () => true);
  const confirm = vi.fn(async () => true);
  await mount("POE2", "Kakao Games", undefined, {
    onKakaoStarterUacRequest: (callback: () => void) => {
      show = callback;
      return () => {};
    },
    declineKakaoStarterUacBypass: decline,
    confirmKakaoStarterUacBypass: confirm,
  });
  await act(async () => show());
  const later = button(".confirm-modal-actions [data-gamepad-cancel]");
  expect(later?.textContent).toContain("나중에");
  await click(later);
  expect(decline).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(document.querySelector(".confirm-modal-actions")).toBeNull();
  await act(async () => show());
  await act(async () => {
    const disable = button(".confirm-modal-actions .btn-confirm-secondary:not([data-gamepad-cancel])");
    disable.click();
    disable.click();
    button(".confirm-modal-actions .btn-confirm-primary").click();
  });
  expect(decline).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});

it("allows controller setup, retries a failed finish and saves onboarding only once", async () => {
  await mount();
  const next = () => button(".onboarding-footer .btn-next");
  await click(next());
  expect(button(".onboarding-footer [data-gamepad-cancel]").textContent).toContain("이전");
  await click(next());
  const card = button(".onboarding-body .uac-card[role=button]");
  expect(card.tabIndex).toBe(0);
  await click(card);
  expect(setConfig).toHaveBeenCalledWith("autoFixPatchError", !DEFAULT_CONFIG.autoFixPatchError);
  await click(next());
  setConfig.mockRejectedValueOnce(new Error("write failed"));
  await click(next());
  expect(button(".onboarding-footer [role=alert]").textContent).toContain("저장하지 못했습니다");
  setConfig.mockClear();
  const finish = next();
  await act(async () => { finish.click(); finish.click(); });
  expect(setConfig).toHaveBeenCalledExactlyOnceWith("showOnboarding", false);
  expect(button(".onboarding-modal-overlay")).toBeNull();
});

const settingsTab = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(".sidebar-item"))
    .find((el) => el.textContent?.includes(label))!;

it("restores a rejected checkbox write and keeps B inside a settings dropdown", async () => {
  await mount();
  await click(button(".settings-button"));
  const autoLaunch = document.querySelector<HTMLInputElement>(".checkbox-input")!;
  const original = autoLaunch.checked;
  setConfig.mockRejectedValueOnce(new Error("write failed"));
  await click(autoLaunch);
  expect(autoLaunch.checked).toBe(original);
  expect(document.querySelector(".shared-toast.error")?.textContent).toContain("저장하지 못했습니다");
  await click(settingsTab("화면"));
  await click(button(".toggle-switch-input"));
  const trigger = button(".custom-select-header");
  await click(trigger);
  const selected = button(".custom-select-option.selected");
  expect(document.activeElement).toBe(selected);
  await act(async () => {
    selected.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
  });
  expect(document.querySelector(".custom-select-list")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("holds POE1 start until quiet sound completes, preserves OFF on failure, then retries", async () => {
  await mount("POE1");
  const quiet = button('button[title^="게임 음향"]');
  let reject!: (reason: Error) => void;
  setConfig.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await act(async () => {
    quiet.click();
    quiet.click();
    play().click();
    engine("MAKO").click();
  });
  expect(setConfig).toHaveBeenCalledExactlyOnceWith("poe1QuietSoundEnabled", true);
  expect(start).not.toHaveBeenCalled();
  expect(play().disabled).toBe(true);
  await act(async () => reject(new Error("음향 적용 실패")));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("음향 적용 실패");
  expect(quiet.textContent).toContain("OFF");
  expect(play().disabled).toBe(false);
  await click(quiet);
  expect(quiet.textContent).toContain("ON");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("retains both theme choices when the first game's write is slow", async () => {
  let saved = DEFAULT_CONFIG.remoteThemeSettings;
  type Themes = typeof saved;
  let finish!: () => void;
  const pending = new Promise<void>((done) => { finish = done; });
  const write = vi.fn(async (key: string, value: Themes) => {
    if (key !== "remoteThemeSettings") return;
    if (value.selectedThemes.POE2 === "auto") await pending;
    saved = value;
  });
  await mount("POE2", "Kakao Games", undefined, {
    getConfig: async (key?: keyof AppConfig) => key === "remoteThemeSettings"
      ? saved : key ? DEFAULT_CONFIG[key] : DEFAULT_CONFIG,
    getThemes: async () => ({
      poe1: [{ id: "theme-one", name: "One" }],
      poe2: [{ id: "theme-two", name: "Two" }],
    }),
    setConfig: write,
  });
  await click(button(".settings-button"));
  await click(settingsTab("화면"));
  const pick = async (game: string) => {
    const item = Array.from(document.querySelectorAll<HTMLElement>(".setting-item"))
      .find((row) => row.textContent?.includes("Path of Exile " + game + " 테마"))!;
    await click(item.querySelector<HTMLElement>(".custom-select-header")!);
    await click(item.querySelector<HTMLElement>(".custom-select-option:not(.selected)")!);
  };
  await pick("1");
  await pick("2");
  await act(async () => finish());
  expect(saved.selectedThemes).toEqual({ POE1: "theme-one", POE2: "theme-two" });
});

it("keeps logout confirmation locked while the session is still being cleared", async () => {
  let notify!: (data: { id: string }) => void;
  let finish!: (value: boolean) => void;
  const logoutSession = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
  await mount("POE2", "Kakao Games", undefined, {
    onAccountUpdate: (cb: typeof notify) => { notify = cb; return () => {}; },
    logoutSession,
  });
  await click(button(".settings-button"));
  await click(settingsTab("계정"));
  await act(async () => notify({ id: "fixture" }));
  await click(button(".settings-content .setting-btn"));
  const confirm = button(".btn-confirm-primary");
  await act(async () => { confirm.click(); confirm.click(); });
  expect(logoutSession).toHaveBeenCalledOnce();
  expect(confirm.disabled).toBe(true);
  await click(button(".confirm-modal-overlay"));
  expect(document.querySelector(".btn-confirm-primary")).toBe(confirm);
  await act(async () => finish(false));
  expect(document.querySelector(".confirm-modal-overlay")).toBeNull();
  expect(button(".settings-content .setting-btn").disabled).toBe(false);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain("실패");
});

it("offers a manual account retry on silence and removes listeners on tab changes", async () => {
  vi.useFakeTimers();
  let notify!: (data: { loginRequired: true }) => void;
  const release = vi.fn();
  await mount("POE1", "Kakao Games", undefined, {
    onAccountUpdate: (handler: typeof notify) => {
      notify = handler;
      return release;
    },
  });
  await click(button(".settings-button"));
  await click(settingsTab("계정"));
  expect(validateAccount).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(12500); });
  const account = () => button(".settings-content .setting-btn");
  expect(account().textContent).toContain("다시 확인");
  expect(validateAccount).toHaveBeenCalledTimes(1);
  await click(account());
  expect(validateAccount).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
  await act(async () => notify({ loginRequired: true }));
  expect(account().textContent).toContain("로그인");
  await click(settingsTab("일반"));
  expect(release).toHaveBeenCalledTimes(2);
});

it("does not launch the old game during a selection write and restores it on failure", async () => {
  await mount();
  let reject!: (reason: Error) => void;
  setConfig.mockImplementationOnce(() => new Promise((_, failed) => { reject = failed; }));
  await act(async () => {
    button('[aria-label="POE1 선택"]').click();
    play().click();
    engine("MAKO").click();
  });
  expect(play().disabled).toBe(true);
  expect(start).not.toHaveBeenCalled();
  expect(setConfig).toHaveBeenCalledExactlyOnceWith("activeGame", "POE1");
  await act(async () => reject(new Error("선택 저장 실패")));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("선택 저장 실패");
  expect(play().disabled).toBe(false);
  await click(play());
  expect(start).toHaveBeenCalledWith({ gameId: "POE2", serviceId: "Kakao Games" });
});

it("keeps a newer game selection when the initial config snapshot arrives late", async () => {
  const observers = new Set<(key: string, value: unknown) => void>();
  let resolve!: (value: AppConfig) => void;
  const loading = new Promise<AppConfig>((done) => { resolve = done; });
  await mount("POE1", "Kakao Games", undefined, {
    getConfig: (key?: keyof AppConfig) => key ? Promise.resolve(DEFAULT_CONFIG[key]) : loading,
    onConfigChange: (cb: (key: string, value: unknown) => void) => {
      observers.add(cb);
      return () => { observers.delete(cb); };
    },
  });
  await act(async () => {
    observers.forEach((notify) => notify("activeGame", "POE2"));
    resolve({ ...DEFAULT_CONFIG, activeGame: "POE1", serviceChannel: "Kakao Games" });
  });
  await click(play());
  expect(start).toHaveBeenCalledWith({ gameId: "POE2", serviceId: "Kakao Games" });
  await act(async () => root.render(null));
  expect(observers.size).toBe(0);
});

it("cancels a repair once, ignores queued progress, and releases IPC subscriptions", async () => {
  let show!: (args: { autoStart: boolean }) => void;
  let progress!: (value: PatchProgress) => void;
  const stop = vi.fn();
  const run = vi.fn();
  const cancel = vi.fn();
  await mount("POE2", "Kakao Games", undefined, {
    onShowPatchFixModal: (cb: typeof show) => { show = cb; return stop; },
    onPatchProgress: (cb: typeof progress) => { progress = cb; return stop; },
    onShowPatchReservationModal: () => stop,
    onGameStatusUpdate: () => stop,
    onShowChangelog: () => stop,
    triggerManualPatchFix: run,
    triggerPatchCancel: cancel,
  });
  await act(async () => show({ autoStart: false }));
  await click(button(".patch-actions .btn-cancel"));
  expect(cancel).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  cancel.mockClear();
  await act(async () => show({ autoStart: false }));
  const confirm = button(".patch-actions .btn-confirm");
  await act(async () => { confirm.click(); confirm.click(); });
  expect(run).toHaveBeenCalledTimes(1);
  const close = button(".patch-actions .btn-cancel");
  await act(async () => { close.click(); close.click(); });
  expect(cancel).toHaveBeenCalledTimes(1);
  const done: PatchProgress = {
    status: "done", current: 1, total: 1, overallProgress: 100, files: [],
  };
  await act(async () => {
    progress({ ...done, status: "downloading" });
    progress(done);
  });
  expect(document.querySelector(".patch-actions")).toBeNull();
  await act(async () => show({ autoStart: true }));
  expect(document.querySelector(".header-progress-info")).toBeNull();
  await act(async () => progress(done));
  expect(document.querySelector(".header-progress-info")?.textContent).toContain("100%");
  expect(button(".patch-actions .btn-confirm").hasAttribute("data-gamepad-cancel")).toBe(true);
  await click(button(".patch-actions .btn-confirm"));
  await act(async () => show({ autoStart: true }));
  await act(async () => progress({ ...done, status: "error", error: "실패" }));
  expect(button(".patch-actions .btn-confirm").hasAttribute("data-gamepad-cancel")).toBe(true);
  await act(async () => root.render(null));
  expect(stop).toHaveBeenCalledTimes(5);
});

it.each(["POE1", "POE2"] as const)(
  "%s freezes the Kakao launch selection and graphics until error or idle",
  async (gameId) => {
    await mount(gameId);
    const other = button(
      gameId === "POE1"
        ? '[aria-label="POE2 선택"]'
        : '[aria-label="POE1 선택"]',
    );
    const channel = button(".custom-dropdown-trigger");
    const status = (value: GameStatusState["status"]) =>
      act(async () =>
        updateStatus({ gameId, serviceId: "Kakao Games", status: value }),
      );
    await act(async () => {
      play().click();
      play().click();
      engine("MAKO").click();
      other.click();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(play().disabled).toBe(true);
    for (const phase of [
      "preparing",
      "processing",
      "authenticating",
      "ready",
    ] as const) {
      await status(phase);
      expect(play().disabled).toBe(true);
      expect(other.getAttribute("aria-disabled")).toBe("true");
      await click(other);
      await click(channel);
      expect(document.querySelector(".custom-dropdown-list")).toBeNull();
      await click(engine("MAKO"));
      await click(engine("LSFG"));
      if (gameId === "POE2") {
        expect(engine("FSR").disabled).toBe(true);
        await click(engine("FSR"));
      }
      await click(play());
    }
    await openPerformance();
    expect(radio("mako").disabled).toBe(true);
    await click(radio("mako"));
    await click(button(".settings-close-btn-inline"));
    expect(setConfig).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    await status("error");
    expect(play().disabled).toBe(false);
    await click(play());
    expect(start).toHaveBeenCalledTimes(2);
    await status("stopping");
    expect(play().disabled).toBe(true);
    await click(play());
    expect(start).toHaveBeenCalledTimes(2);
    await status("idle");
    expect(play().disabled).toBe(false);
    await click(other);
    expect(setConfig).toHaveBeenCalledWith(
      "activeGame",
      gameId === "POE1" ? "POE2" : "POE1",
    );
    await click(channel);
    await click(button(".custom-dropdown-item:not(.selected)"));
    expect(setConfig).toHaveBeenCalledWith("serviceChannel", "GGG");
    await click(engine("MAKO"));
    expect(setConfig).toHaveBeenCalledWith("frameGenerationMode", "mako");
  },
);

it("defers account validation until the active Kakao login has released its window", async () => {
  await mount();
  const context = { gameId: "POE2", serviceId: "Kakao Games" } as const;
  await click(play());
  await act(async () => updateStatus({ ...context, status: "authenticating" }));
  await click(button(".settings-button"));
  await click(
    Array.from(document.querySelectorAll<HTMLButtonElement>(".sidebar-item"))
      .find((el) => el.textContent?.includes("계정"))!,
  );
  expect(document.body.textContent).toContain("끝나면 카카오 계정을 확인");
  expect(validateAccount).not.toHaveBeenCalled();
  await act(async () => updateStatus({ ...context, status: "idle" }));
  expect(validateAccount).toHaveBeenCalledExactlyOnceWith("Kakao Games");
  expect(document.body.textContent).not.toContain("끝나면 카카오 계정을 확인");
});

it("ignores a late idle snapshot and unlocks graphics when running", async () => {
  let finish!: (status: GameStatusState) => void;
  await mount(
    "POE2",
    "Kakao Games",
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const context = { gameId: "POE2", serviceId: "Kakao Games" } as const;
  await act(async () => updateStatus({ ...context, status: "preparing" }));
  await act(async () => finish({ ...context, status: "idle" }));
  expect(play().disabled).toBe(true);
  expect(engine("FSR").disabled).toBe(true);
  await act(async () => updateStatus({ ...context, status: "running" }));
  expect(play().disabled).toBe(true);
  expect(engine("FSR").disabled).toBe(false);
});

it("allows a retry if no start IPC status arrives", async () => {
  await mount();
  vi.useFakeTimers();
  await click(play());
  expect(engine("FSR").disabled).toBe(true);
  await act(async () => vi.advanceTimersByTime(1600));
  expect(play().disabled).toBe(false);
  await click(play());
  expect(start).toHaveBeenCalledTimes(2);
});

it("keeps a long authentication locked after the IPC fallback deadline", async () => {
  await mount();
  vi.useFakeTimers();
  await click(play());
  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "authenticating",
    }),
  );
  await act(async () => vi.advanceTimersByTime(5000));
  await click(play());
  expect(start).toHaveBeenCalledTimes(1);
  expect(engine("FSR").disabled).toBe(true);
});

it("allows an immediate retry when the start IPC throws", async () => {
  await mount();
  start.mockImplementationOnce(() => {
    throw new Error("실행 요청 실패");
  });
  await click(play());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "실행 요청 실패",
  );
  expect(engine("FSR").disabled).toBe(false);
  await click(play());
  expect(start).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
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

it("never offers a write to Kakao's POE2 folder from GGG", async () => {
  await mount("POE2", "GGG");
  expect(engine("FSR")).toBeUndefined();
});

it("sends a single GGG start before the first status and allows a fresh launch on return", async () => {
  await mount("POE1", "GGG");
  const context = { gameId: "POE1", serviceId: "GGG" } as const;
  await act(async () => {
    play().click();
    play().click();
    button('[aria-label="POE2 선택"]').click();
  });
  expect(start).toHaveBeenCalledExactlyOnceWith(context);
  expect(setConfig).not.toHaveBeenCalled();
  expect(play().disabled).toBe(true);
  await act(async () => updateStatus({ ...context, status: "running" }));
  expect(play().disabled).toBe(true);
  await act(async () => updateStatus({ ...context, status: "idle" }));
  await click(play());
  expect(start).toHaveBeenCalledTimes(2);
});

it("does not promise a renderer change for GGG", async () => {
  await mount("POE1", "GGG");
  await act(async () =>
    updateStatus({ gameId: "POE1", serviceId: "GGG", status: "preparing" }),
  );
  expect(play().disabled).toBe(true);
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
