import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { GameStateProvider } from "./contexts/GameStateContext";
import { SETTINGS_CONFIG } from "./settings/settings-config";
import { DEFAULT_CONFIG } from "../shared/config";

import type { SettingButton, SettingChangeContext } from "./settings/types";
import type {
  AccountUpdateData,
  AppConfig,
  GameStatusState,
} from "../shared/types";

let root: Root;
let updateStatus: (status: GameStatusState) => void;
let notifyAccount: ((data: AccountUpdateData) => void) | undefined;
let accountSubscribeCount = 0;
const openKakaoSecurityCenter = vi.fn<() => Promise<boolean>>();
const getPCAutoProceed = vi.fn<typeof window.electronAPI.getPCAutoProceed>();
const clearPCAutoProceed = vi.fn<() => Promise<boolean>>();
const logoutSession = vi.fn<() => Promise<boolean>>();

const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const click = (element: HTMLElement) => act(async () => element.click());
const securityCenterButton = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>(".settings-content .setting-btn"),
  ).find((el) => el.textContent?.trim() === "보안센터 열기");
const accountButton = () =>
  document.querySelector<HTMLButtonElement>(".settings-content .setting-btn")!;
const autoProceedButton = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-content .setting-btn"))
    .find((el) => el.closest(".setting-item")?.textContent?.includes("지정 PC 확인 자동 진행"))!;

async function mount(
  serviceChannel: AppConfig["serviceChannel"] = "Kakao Games",
  cachedAccountId: string | undefined = "stale-cached-id",
) {
  const config: AppConfig = {
    ...DEFAULT_CONFIG,
    serviceChannel,
    activeGame: "POE2",
    showOnboarding: false,
    kakaoAccountId: cachedAccountId,
  };
  vi.stubGlobal(
    "electronAPI",
    new Proxy<Record<string, unknown>>(
      {
        isSteamDeck: async () => true,
        getConfig: async (key?: keyof AppConfig) =>
          key ? config[key] : config,
        setConfig: vi.fn(async () => undefined),
        triggerAccountValidation: vi.fn(),
        showLoginWindow: vi.fn(),
        onAccountUpdate: (cb: (data: AccountUpdateData) => void) => {
          accountSubscribeCount++;
          notifyAccount = cb;
          return () => {
            if (notifyAccount === cb) notifyAccount = undefined;
          };
        },
        openKakaoSecurityCenter,
        getPCAutoProceed,
        clearPCAutoProceed,
        logoutSession,
        onGameStatusUpdate: (cb: typeof updateStatus) => {
          updateStatus = cb;
          return () => {};
        },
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
}

async function openAccountSettings() {
  await click(button(".settings-button"));
  await click(
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(".sidebar-item"),
    ).find((el) => el.textContent?.includes("계정"))!,
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  notifyAccount = undefined;
  accountSubscribeCount = 0;
  openKakaoSecurityCenter.mockReset().mockResolvedValue(true);
  getPCAutoProceed.mockReset().mockResolvedValue(false);
  clearPCAutoProceed.mockReset().mockResolvedValue(true);
  logoutSession.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("only allows clearing a saved PC confirmation, even when login is required", async () => {
  await mount("Kakao Games", "");
  expect(getPCAutoProceed).not.toHaveBeenCalled();
  await openAccountSettings();
  expect(autoProceedButton().disabled).toBe(true);
  await click(autoProceedButton());
  expect(clearPCAutoProceed).not.toHaveBeenCalled();

  await click(button(".settings-close-btn-inline"));
  getPCAutoProceed.mockResolvedValue(true);
  await openAccountSettings();
  await act(async () => notifyAccount?.({ loginRequired: true }));
  const btn = autoProceedButton();
  const description = btn.closest(".setting-item")?.textContent;
  expect(description).toContain("이 기기의 모든 카카오 계정");
  expect(description).toContain("공식 스타터");
  expect(description).toContain("카카오가 요청하는 인증");
  expect(btn.textContent).toBe("자동 진행 해제");
  expect(btn.disabled).toBe(false);
  getPCAutoProceed.mockResolvedValue(false);
  await act(async () => {
    btn.click();
    btn.click();
  });
  expect(clearPCAutoProceed).toHaveBeenCalledOnce();
  expect(btn.disabled).toBe(true);
  expect(btn.textContent).toBe("자동 진행 꺼짐");
  expect(window.electronAPI.triggerAccountValidation).toHaveBeenCalledTimes(2);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
  expect(logoutSession).not.toHaveBeenCalled();
});

it("retries a failed PC status check without clearing, and keeps the action after a failed clear", async () => {
  await mount();
  getPCAutoProceed.mockRejectedValue(new Error("IPC unavailable"));
  await openAccountSettings();
  const btn = autoProceedButton();
  expect(btn.textContent).toBe("다시 확인");
  getPCAutoProceed.mockResolvedValue(true);
  await click(btn);
  expect(clearPCAutoProceed).not.toHaveBeenCalled();
  expect(btn.textContent).toBe("자동 진행 해제");
  clearPCAutoProceed.mockResolvedValueOnce(false);
  await click(btn);
  expect(btn.disabled).toBe(false);
  expect(btn.textContent).toBe("자동 진행 해제");
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain("해제하지 못했습니다");
  clearPCAutoProceed.mockRejectedValueOnce(new Error("IPC unavailable"));
  await click(btn);
  expect(btn.disabled).toBe(false);
  expect(btn.textContent).toBe("자동 진행 해제");
  expect(window.electronAPI.triggerAccountValidation).toHaveBeenCalledOnce();
});

it("offers deletion of an unusable device record and keeps a failed deletion retryable", async () => {
  getPCAutoProceed.mockResolvedValue("unavailable");
  await mount("Kakao Games", "");
  await openAccountSettings();
  const btn = autoProceedButton();
  const row = btn.closest(".setting-item")!;
  expect(row.textContent).toContain("자동 진행을 보류");
  expect(btn.textContent).toBe("저장 기록 삭제");
  expect(btn.disabled).toBe(false);
  clearPCAutoProceed.mockResolvedValueOnce(false);
  await click(btn);
  expect(btn.disabled).toBe(false);
  expect(row.querySelectorAll(".variant-warning")).toHaveLength(1);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain("삭제하지 못했습니다");
  getPCAutoProceed.mockResolvedValue(false);
  await click(btn);
  expect(clearPCAutoProceed).toHaveBeenCalledTimes(2);
  expect(btn.textContent).toBe("자동 진행 꺼짐");
  expect(btn.disabled).toBe(true);
  expect(row.querySelector(".variant-warning")).toBeNull();
  expect(logoutSession).not.toHaveBeenCalled();
});

it("refreshes PC confirmation after returning from Security Center and discards a late reply", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  await click(securityCenterButton()!);
  expect(autoProceedButton().disabled).toBe(true);

  let delayed!: (value: boolean) => void;
  getPCAutoProceed.mockReturnValueOnce(new Promise<boolean>(resolve => { delayed = resolve; }));
  const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  await focus();
  getPCAutoProceed.mockResolvedValue(true);
  await focus();
  await act(async () => delayed(false));
  expect(autoProceedButton().textContent).toBe("자동 진행 해제");
  expect(autoProceedButton().disabled).toBe(false);
  expect(window.electronAPI.triggerAccountValidation).toHaveBeenCalledOnce();

  await click(button(".settings-close-btn-inline"));
  getPCAutoProceed.mockClear();
  await focus();
  expect(getPCAutoProceed).not.toHaveBeenCalled();
});

it("keeps device consent through session expiry, relogin, account changes and logout", async () => {
  getPCAutoProceed.mockResolvedValue(true);
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  await act(async () => notifyAccount?.({ loginRequired: true }));
  expect(autoProceedButton().disabled).toBe(false);

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  await act(async () => notifyAccount?.({ id: "another-user" }));
  expect(autoProceedButton().disabled).toBe(false);
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).toHaveBeenCalledOnce();
  expect(autoProceedButton().textContent).toBe("자동 진행 해제");
  expect(autoProceedButton().disabled).toBe(false);
  expect(getPCAutoProceed).toHaveBeenCalledOnce();
  expect(clearPCAutoProceed).not.toHaveBeenCalled();
});

it("keeps the Security Center button disabled during checking even with cached account ID", async () => {
  await mount("Kakao Games", "stale-cached-id");
  await openAccountSettings();

  const kakaoSection = Array.from(
    document.querySelectorAll<HTMLElement>(".settings-section"),
  ).find((section) => section.textContent?.includes("Kakao 계정 연동"));
  expect(kakaoSection).toBeDefined();

  const btn = securityCenterButton()!;
  expect(btn).toBeDefined();
  expect(kakaoSection?.contains(btn)).toBe(true);
  expect(btn.tagName).toBe("BUTTON");
  expect(accountSubscribeCount).toBe(1);
  expect(btn.disabled).toBe(true);
  expect(btn.closest(".setting-item")?.classList.contains("is-disabled")).toBe(
    true,
  );
  expect(btn.title).toContain("확인");

  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it.each([
  ["login-required", { loginRequired: true }],
  ["login-required with an old ID", { loginRequired: true, id: "old" }],
  ["error", {}],
  ["whitespace-only id", { id: "   " }],
] as const)(
  "keeps the Security Center button disabled when account status is %s",
  async (_label, payload) => {
    await mount();
    await openAccountSettings();

    const btn = securityCenterButton()!;
    await act(async () => notifyAccount?.(payload));
    expect(btn.disabled).toBe(true);
    expect(btn.title.length).toBeGreaterThan(0);
    expect(btn.closest(".setting-item")?.textContent).toContain(btn.title);

    await click(btn);
    expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
  },
);

it("rechecks a slow post-login sync once and still requires a verified account", async () => {
  vi.useFakeTimers();
  await mount();
  await openAccountSettings();
  const validate = window.electronAPI.triggerAccountValidation;
  await act(async () => notifyAccount?.({ loginRequired: true }));
  await click(accountButton());
  await act(async () => notifyAccount?.({ validation: "after-login" }));
  expect(accountButton().disabled).toBe(true);
  expect(validate).toHaveBeenCalledTimes(1);
  await act(async () => notifyAccount?.({ validation: "timed-out" }));
  expect(validate).toHaveBeenCalledTimes(2);
  expect(securityCenterButton()!.disabled).toBe(true);
  await act(async () => notifyAccount?.({ validation: "timed-out" }));
  expect(validate).toHaveBeenCalledTimes(2);
  expect(accountButton().textContent).toContain("다시 확인");
  await act(async () => notifyAccount?.({ id: "verified" }));
  expect(securityCenterButton()!.disabled).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(13000); });
  expect(accountButton().textContent).toContain("연동 해제");
});

it("keeps the Security Center button disabled after the 12s validation timeout", async () => {
  vi.useFakeTimers();
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  expect(btn.disabled).toBe(true);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(12500);
  });

  expect(accountButton().textContent).toContain("다시 확인");
  expect(btn.disabled).toBe(true);
  expect(btn.title).toContain("확인");
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it("enables the button only when verified, shows toasts, and prevents duplicate clicks while opening", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  expect(btn.disabled).toBe(true);

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  expect(btn.getAttribute("title")).toBeNull();
  expect(btn.closest(".setting-item")?.textContent).not.toContain("확인하고 있습니다");

  let resolveOpen!: (value: boolean) => void;
  openKakaoSecurityCenter.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => { resolveOpen = resolve; }),
  );
  await act(async () => {
    btn.click();
    btn.click();
  });
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
  expect(btn.disabled).toBe(true);

  await act(async () => resolveOpen(true));
  expect(btn.disabled).toBe(false);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "보안센터 창을 열었습니다",
  );

  openKakaoSecurityCenter.mockResolvedValueOnce(false);
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "진행 중인 인증이나 로그아웃이 끝난 뒤",
  );

  openKakaoSecurityCenter.mockRejectedValueOnce(new Error("ipc error"));
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(3);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "요청에 실패했습니다",
  );
});

it("disables the button immediately after logout confirmation and on account reset event", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);

  await act(async () => notifyAccount?.({ id: null as unknown as string, loginRequired: true }));
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).toHaveBeenCalledOnce();
  expect(accountButton().textContent).toContain("로그인");
  expect(document.querySelector(".settings-content")?.textContent).not.toContain("kakao-user");
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it("rejects a click queued alongside a login reset before React repaints", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  await act(async () => {
    notifyAccount?.({ loginRequired: true });
    securityCenterButton()!.click();
  });
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it("ignores login and logout clicks from a previous account before React repaints", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ loginRequired: true }));
  await act(async () => {
    notifyAccount?.({ id: "first" });
    accountButton().click();
  });
  expect(window.electronAPI.showLoginWindow).not.toHaveBeenCalled();
  await act(async () => {
    notifyAccount?.({ id: "second" });
    accountButton().click();
  });
  expect(document.querySelector(".btn-confirm-primary")).toBeNull();
  expect(document.querySelector(".settings-content")?.textContent).toContain("second");
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).toHaveBeenCalledOnce();
  await click(accountButton());
  expect(window.electronAPI.showLoginWindow).toHaveBeenCalledOnce();
});

it("blocks security center on logout until a fresh verification after a failure", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  let finish!: (value: boolean) => void;
  logoutSession.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(securityCenterButton()!.disabled).toBe(true);
  await act(async () => notifyAccount?.({ id: "obsolete" }));
  expect(securityCenterButton()!.disabled).toBe(true);
  expect(document.querySelector(".settings-content")?.textContent).not.toContain("obsolete");
  await act(async () => finish(false));
  expect(securityCenterButton()!.disabled).toBe(true);
  expect(accountButton().textContent).toContain("다시 확인");
  await click(accountButton());
  await act(async () => notifyAccount?.({ id: "fresh" }));
  expect(securityCenterButton()!.disabled).toBe(false);
});

it("cancels a stale logout confirmation when the account requires login", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  await click(accountButton());
  await act(async () => notifyAccount?.({ loginRequired: true }));
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).not.toHaveBeenCalled();
  expect(accountButton().textContent).toContain("로그인");
  expect(securityCenterButton()!.disabled).toBe(true);
});

it("does not apply a previous account's logout confirmation to a newly verified account", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "first" }));
  await click(accountButton());
  await act(async () => notifyAccount?.({ id: "second" }));
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).not.toHaveBeenCalled();
  expect(document.querySelector(".settings-content")?.textContent).toContain("second");
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).toHaveBeenCalledOnce();
});

it("ignores an old logout completion after an account row remount", async () => {
  await mount();
  await openAccountSettings();
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  let finish!: (value: boolean) => void;
  logoutSession.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  for (const status of ["authenticating", "idle"] as const) {
    await act(async () => updateStatus({ gameId: "POE2", serviceId: "Kakao Games", status }));
  }
  await act(async () => notifyAccount?.({ id: "new-user" }));
  await act(async () => finish(false));
  expect(accountButton().textContent).toContain("연동 해제");
  expect(securityCenterButton()!.disabled).toBe(false);
});

it("disables the button during authenticating and requires fresh verification after returning to idle", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  const obsolete = notifyAccount!;
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "authenticating",
    }),
  );
  expect(btn.disabled).toBe(true);
  expect(btn.title).toContain("실행 준비");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(getPCAutoProceed).toHaveBeenCalledOnce();
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "idle",
    }),
  );
  await act(async () => obsolete({ id: "stale" }));
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
});

it("defensively returns early from onClickListener unless account status is verified", async () => {
  await mount();
  const accountCat = SETTINGS_CONFIG.find((cat) => cat.id === "account")!;
  const kakaoSection = accountCat.sections.find(
    (sec) => sec.id === "acc_kakao",
  )!;
  const item = kakaoSection.items.find(
    (entry) => entry.id === "kakaoSecurityCenter",
  ) as SettingButton;

  const baseContext = {
    reload: vi.fn(),
    showToast: vi.fn(),
    addDescription: vi.fn(),
    resetDescription: vi.fn(),
    setLabel: vi.fn(),
    setDisabled: vi.fn(),
    setVisible: vi.fn(),
    showConfirm: vi.fn(),
    setValue: vi.fn(),
    setButtonText: vi.fn(),
    setVariant: vi.fn(),
    setOptions: vi.fn(),
    getButtonText: () => "보안센터 열기",
    getVariant: () => "default" as const,
  } satisfies Omit<SettingChangeContext, "getAccountStatus">;

  await item.onClickListener!(baseContext);
  for (const status of ["checking", "logging-out", "login-required", "error"] as const) {
    await item.onClickListener!({
      ...baseContext,
      getAccountStatus: () => status,
    });
  }
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await item.onClickListener!({
    ...baseContext,
    getAccountStatus: () => "verified",
  });
  expect(openKakaoSecurityCenter).toHaveBeenCalledOnce();
});
