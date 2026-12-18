// @vitest-environment-options {"url":"https://pathofexile2.kakaogames.com/main#autoStart"}
/// <reference types="vitest/jsdom" />
import { ipcRenderer } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  ipcRenderer: { send: vi.fn(), invoke: vi.fn(), on: vi.fn() },
}));
vi.mock("../utils/preload-logger", () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Current official homepage markup, checked by HTTP GET on 2026-11-05.
const startButton =
  '<button type="button" class="btn_start"><span class="ir_pm">GAME START</span></button>';
const introModal = `
  <div id="layerIntro" class="popup_layer popup_intro on">
    <div class="inner_popup_layer">
      <div class="layer_body"></div>
      <div class="layer_foot">
        <button type="button" class="btn_close"><span class="ico_close">팝업 닫기</span></button>
        <button type="button" class="btn_today">오늘 하루<br>그만보기</button>
      </div>
    </div>
  </div>`;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function loadPage(game = "POE2", page?: string, trigger = "GAME_START_" + game) {
  jsdom.reconfigure({
    url: page ?? (
      game === "POE1"
        ? "https://poe.kakaogames.com/#autoStart"
        : "https://pathofexile2.kakaogames.com/main#autoStart"),
  });
  vi.mocked(ipcRenderer.invoke).mockResolvedValue(trigger);
  let ready: (() => Promise<void>) | undefined;
  vi.spyOn(window, "addEventListener").mockImplementation((event, listener) => {
    if (event === "DOMContentLoaded") ready = listener as () => Promise<void>;
  });
  await import("../kakao/preload");
  await ready?.();
}

describe.each([
  ["Daum", "https://logins.daum.net/loginform.do", "login__container--btn-kakao"],
  ["Kakao member", "https://member.kakaogames.com/login", "btn-common btn-type--icon btn-type__emph3"],
])("%s login readiness", (_name, page, classes) => {
  it.each(["disabled", "aria-disabled"])("waits for %s to clear before one click", async (attribute) => {
    const button = document.createElement("button");
    button.className = classes;
    button.textContent = "카카오 로그인";
    button.setAttribute(attribute, "true");
    const click = vi.fn();
    button.addEventListener("click", click);
    document.body.appendChild(button);
    await loadPage("POE2", page);
    expect(click).not.toHaveBeenCalled();
    button.removeAttribute(attribute);
    await vi.advanceTimersByTimeAsync(1);
    expect(click).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(11000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN"])("shows an unresolved %s page for manual input", async (trigger) => {
    await loadPage("POE2", page, trigger);
    await vi.advanceTimersByTimeAsync(1200);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps validation hidden and reports that login is needed on timeout", async () => {
    await loadPage("POE2", page, "ACCOUNT_VALIDATION");
    await vi.advanceTimersByTimeAsync(10000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:login-required");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("current Kakao POE2 homepage start flow", () => {
  it.each(["POE1", "POE2"])("recognizes the %s starter popup before generic device verification", async (game) => {
    document.body.innerHTML = '<button class="popup__link--confirm">Confirm</button>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage(game, "https://security-center.kakaogames.com/popup/install_kakaogamesstarter");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.send).toHaveBeenCalledWith("automation:update-timeout", -1, "StarterInstallPopupHandler");
    expect(vi.mocked(ipcRenderer.send).mock.calls.some(([channel, status]) =>
      channel === "game-status-update" && status === "authenticating")).toBe(false);
    expect(clicked).not.toHaveBeenCalled();
  });

  it("still handles ordinary security center prompts as verification", async () => {
    document.body.innerHTML = '<button class="popup__link--confirm">Confirm</button>';
    await loadPage("POE2", "https://security-center.kakaogames.com/verification");
    expect(ipcRenderer.send).toHaveBeenCalledWith("automation:update-timeout", -1, "SecurityCenterHandler");
    expect(vi.mocked(ipcRenderer.send).mock.calls.some(([channel, status]) =>
      channel === "game-status-update" && status === "authenticating")).toBe(true);
  });

  it("signals a login prompt once, without the page text, account or query", async () => {
    Object.defineProperty(document.body, "innerText", {
      configurable: true,
      value: "로그인이 필요한 서비스입니다. TestNickname",
    });
    try {
      await loadPage("POE2", "https://pubsvc.kakaogames.com/gamestart/poe2.html?key=testSecret");
      document.body.append(document.createElement("span"));
      await vi.advanceTimersByTimeAsync(5);
      const prompts = vi.mocked(ipcRenderer.send).mock.calls.filter(
        ([channel]) => channel === "automation:login-required",
      );
      expect(prompts).toEqual([["automation:login-required"]]);
      await vi.advanceTimersByTimeAsync(30000);
    } finally {
      Reflect.deleteProperty(document.body, "innerText");
    }
  });

  it("waits for the completion page to enable the actual launch control", async () => {
    document.body.innerHTML =
      '<button class="btn-start-game" disabled><span class="btn_g"></span></button>';
    const button = document.querySelector("button")!;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    await loadPage("POE2", "https://pubsvc.kakaogames.com/gamestart/completed.html");
    expect(clicked).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(clicked).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("clicks the current homepage start button without timing out", async () => {
    document.body.innerHTML = startButton;
    const started = vi.fn();
    document.querySelector(".btn_start")!.addEventListener("click", started);

    await loadPage();
    await vi.advanceTimersByTimeAsync(11000);

    expect(started).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).toHaveBeenCalledWith(
      "automation:update-timeout",
      expect.any(Number),
      "Poe2MainHandler",
    );
    expect(ipcRenderer.send).not.toHaveBeenCalledWith(
      "kakao:automation-failure",
      expect.anything(),
    );
  });

  it("dismisses an active intro for today before clicking start", async () => {
    document.body.innerHTML = introModal + startButton;
    const clicked: string[] = [];
    for (const button of document.querySelectorAll("button")) {
      button.addEventListener("click", () => clicked.push(button.className));
    }

    await loadPage();

    expect(clicked).toEqual(["btn_today", "btn_start"]);
  });

  it("skips disabled copies of the start button and uses one enabled button", async () => {
    document.body.innerHTML =
      '<button class="btn_start" aria-disabled="true"></button>' +
      startButton +
      startButton;
    const clicked: number[] = [];
    document.querySelectorAll("button").forEach((button, index) => {
      button.addEventListener("click", () => clicked.push(index));
    });
    await loadPage();
    expect(clicked).toEqual([1]);
  });
});

describe.each(["POE1", "POE2"])("%s game start readiness", (game) => {
  function addButton() {
    const button = document.createElement("button");
    if (game === "POE1") button.id = "signupButton";
    else button.className = "btn_start";
    const started = vi.fn();
    button.addEventListener("click", started);
    document.body.appendChild(button);
    return { button, started };
  }

  it("waits for a disabled button to be enabled, then stops observing", async () => {
    const { button, started } = addButton();
    button.disabled = true;
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    await loadPage(game);
    expect(started).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    button.disabled = true;
    button.disabled = false;
    document.body.appendChild(document.createElement("div"));
    await vi.advanceTimersByTimeAsync(11000);
    expect(started).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).not.toHaveBeenCalledWith(
      "kakao:automation-failure",
      expect.anything(),
    );
  });

  it("handles a late button whose aria-disabled attribute changes in place", async () => {
    await loadPage(game);
    const { button, started } = addButton();
    button.setAttribute("aria-disabled", "true");
    await vi.advanceTimersByTimeAsync(500);
    expect(started).not.toHaveBeenCalled();
    button.setAttribute("aria-disabled", "false");
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports one timeout and never clicks after the deadline", async () => {
    const { button, started } = addButton();
    button.disabled = true;
    await loadPage(game);
    await vi.advanceTimersByTimeAsync(10000);
    expect(ipcRenderer.send).toHaveBeenCalledWith(
      "kakao:automation-failure",
      expect.objectContaining({ errorCode: "KAKAO_START_BUTTON_TIMEOUT" }),
    );
    button.disabled = false;
    document.body.appendChild(document.createElement("div"));
    await vi.advanceTimersByTimeAsync(10000);
    expect(started).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(ipcRenderer.send)
        .mock.calls.filter(
          ([channel]) => channel === "kakao:automation-failure",
        ),
    ).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
