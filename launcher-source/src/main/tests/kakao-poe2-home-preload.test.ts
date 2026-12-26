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

async function loadPage(game = "POE2", page?: string, trigger = "GAME_START_" + game, approval = false) {
  jsdom.reconfigure({
    url: page ?? (
      game === "POE1"
        ? "https://poe.kakaogames.com/#autoStart"
        : "https://pathofexile2.kakaogames.com/main#autoStart"),
  });
  vi.mocked(ipcRenderer.invoke).mockImplementation(async channel => channel === "kakao:prepare-pc-verification" ? approval : trigger);
  let ready: (() => Promise<void>) | undefined;
  vi.spyOn(window, "addEventListener").mockImplementation((event, listener) => {
    if (event === "DOMContentLoaded") ready = listener as () => Promise<void>;
  });
  await import("../kakao/preload");
  await ready?.();
}

describe("manual login returning to the homepage", () => {
  const home = "https://poe.kakaogames.com/";
  it.each([
    "https://accounts.kakao.com/login/simple",
    "https://accounts.kakao.com/verification",
    "https://kauth.kakao.com/oauth/authorize",
  ])("reveals a stalled manual login instead of leaving %s hidden", async (url) => {
    await loadPage("POE1", url, "ACCOUNT_MANUAL_LOGIN");
    await vi.advanceTimersByTimeAsync(1200);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("account:manual-login-complete");
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not reveal a manual login that already redirected", async () => {
    await loadPage("POE1", "https://accounts.kakao.com/login/simple", "ACCOUNT_MANUAL_LOGIN");
    jsdom.reconfigure({ url: home });
    await vi.advanceTimersByTimeAsync(1200);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
  });
  it("waits for a usable login button instead of declaring success on the signed-out home", async () => {
    document.body.innerHTML = '<button class="kg-ggb__btn--login" disabled>로그인</button>';
    const button = document.querySelector("button")!;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    await loadPage("POE1", home, "ACCOUNT_MANUAL_LOGIN");
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("account:trigger-validation", "Kakao Games");
    expect(clicked).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(10001);
    expect(clicked).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("account:manual-login-complete");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true, "stalled-login");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    '<button class="kg-ggb__btn--my-info"><em>account</em></button>',
    '<div id="statusBar"><div class="statusItem loggedInStatus"><div class="profile-link"><a>account</a></div></div></div>',
  ])("asks for validation once after account UI appears, without sending the account text", async html => {
    await loadPage("POE1", home, "ACCOUNT_MANUAL_LOGIN");
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("account:manual-login-complete");
    document.body.innerHTML = html;
    await vi.advanceTimersByTimeAsync(1);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(10001);
    const events = vi.mocked(ipcRenderer.send).mock.calls.filter(([name]) => name.startsWith("account:"));
    expect(events).toEqual([["account:manual-login-complete"]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("hidden account validation", () => {
  it.each(["ACCOUNT_VALIDATION", "ACCOUNT_MANUAL_LOGIN"])(
    "ignores hidden or empty account placeholders during %s", async (trigger) => {
      document.body.innerHTML = `
        <div hidden>
          <button class="kg-ggb__btn--my-info"><em>old</em></button>
          <button class="kg-ggb__btn--login"></button>
        </div>
        <button class="kg-ggb__btn--my-info"><em> </em></button>
        <button id="login" class="kg-ggb__btn--login"></button>
        <div id="statusBar"><div class="statusItem loggedInStatus">
          <span class="profile-link" style="display:none"><a>old</a></span>
        </div></div>`;
      const click = vi.fn();
      document.getElementById("login")!.addEventListener("click", click);
      await loadPage("POE1", "https://poe.kakaogames.com/", trigger);
      expect(click).toHaveBeenCalledOnce();
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("account:manual-login-complete");
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("kakao:account-id-fetched", "old");
      document.querySelectorAll("em")[1].textContent = "signed-in";
      document.querySelector("a")!.textContent = "new";
      await vi.advanceTimersByTimeAsync(1);
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("kakao:account-id-fetched", "new");
      document.querySelector<HTMLElement>(".profile-link")!.style.display = "block";
      await vi.advanceTimersByTimeAsync(10000);
      if (trigger === "ACCOUNT_VALIDATION")
        expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:account-id-fetched", "new");
      else
        expect(ipcRenderer.send).toHaveBeenCalledWith("account:manual-login-complete");
      expect(click).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["ACCOUNT_MANUAL_LOGIN", "ACCOUNT_VALIDATION"])(
    "recognizes an in-place account text update during %s", async (trigger) => {
      document.body.innerHTML = `
        <button class="kg-ggb__btn--my-info"><em> </em></button>
        <div id="statusBar"><div class="statusItem loggedInStatus">
          <span class="profile-link"><a> </a></span>
        </div></div>`;
      await loadPage("POE1", "https://poe.kakaogames.com/", trigger);
      document.querySelector("em")!.firstChild!.nodeValue = "test";
      document.querySelector("a")!.firstChild!.nodeValue = "test";
      await vi.advanceTimersByTimeAsync(10001);
      if (trigger === "ACCOUNT_VALIDATION")
        expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:account-id-fetched", "test");
      else
        expect(ipcRenderer.send).toHaveBeenCalledWith("account:manual-login-complete");
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    "https://poe.kakaogames.com/#validateLogin",
    "https://logins.daum.net/loginform.do",
    "https://member.kakaogames.com/login",
  ])("keeps the main process deadline on %s even if navigation stalls", async (url) => {
    await loadPage("POE1", url, "ACCOUNT_VALIDATION");
    await vi.advanceTimersByTimeAsync(10001);
    expect(ipcRenderer.send).toHaveBeenCalledWith("account:update-timeout", 10000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only clicks an enabled header login once across unrelated DOM changes", async () => {
    document.body.innerHTML = '<button class="kg-ggb__btn--login" disabled></button>';
    const button = document.querySelector("button")!;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    await loadPage("POE1", undefined, "ACCOUNT_VALIDATION");
    expect(clicked).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(clicked).toHaveBeenCalledOnce();
    for (let i = 0; i < 2; i++) {
      document.body.append(document.createElement("span"));
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(10000);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("keeps watching for the account after the session sync link becomes enabled", async () => {
    document.body.innerHTML = `
      <button class="kg-ggb__btn--my-info"><em>test</em></button>
      <div id="statusBar"><div class="row2 loggedOut">
        <a class="statusItem" aria-disabled="true">로그인</a>
      </div></div>`;
    const link = document.querySelector("a")!;
    const clicked = vi.fn();
    link.addEventListener("click", clicked);
    await loadPage("POE1", undefined, "ACCOUNT_VALIDATION");
    expect(clicked).not.toHaveBeenCalled();
    link.removeAttribute("aria-disabled");
    await vi.advanceTimersByTimeAsync(1);
    expect(clicked).toHaveBeenCalledOnce();
    document.querySelector("#statusBar")!.innerHTML =
      '<div class="statusItem loggedInStatus"><span class="profile-link"><a>test</a></span></div>';
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:account-id-fetched", "test");
    expect(vi.getTimerCount()).toBe(0);
  });
});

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
    jsdom.reconfigure({ url: "https://accounts.kakao.com/login" });
    await vi.advanceTimersByTimeAsync(11000);
    expect(vi.mocked(ipcRenderer.send).mock.calls.some(([channel, visible]) =>
      channel === "window-visibility-request" && visible)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN", "ACCOUNT_VALIDATION"])(
    "allows manual recovery if a click never redirects during %s", async (trigger) => {
      document.body.innerHTML = '<button class="' + classes + '">카카오 로그인</button>';
      const clicked = vi.fn();
      document.querySelector("button")!.addEventListener("click", clicked);
      await loadPage("POE2", page, trigger);
      await vi.advanceTimersByTimeAsync(1200);
      expect(clicked).toHaveBeenCalledOnce();
      const reveals = () => vi.mocked(ipcRenderer.send).mock.calls
        .filter(([channel, visible]) => channel === "window-visibility-request" && visible);
      expect(reveals()).toEqual([]);
      await vi.advanceTimersByTimeAsync(11000);
      expect(reveals()).toEqual(trigger === "ACCOUNT_VALIDATION"
        ? [] : [["window-visibility-request", true, "stalled-login"]]);
      expect(clicked).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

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

describe("login page visibility and cleanup", () => {
  const verification = "https://security-center.kakaogames.com/verification";
  it.each([
    ["login", '<input type="checkbox" name="saveSignedIn">'],
    ["qr_login", '<label id="label-staySignedIn"></label><input type="checkbox" name="staySignedIn">'],
  ])("releases the %s observer after late controls appear", async (path, controls) => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    await loadPage("POE2", "https://accounts.kakao.com/" + path);
    document.body.innerHTML = controls;
    await vi.advanceTimersByTimeAsync(10001);
    expect(disconnect).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("waits for PC consent before starting the site timer (%s)", async approved => {
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const click = vi.fn();
    document.querySelector("button")!.addEventListener("click", click);
    await loadPage("POE2", verification, "GAME_START_POE2", approved);
    await vi.advanceTimersByTimeAsync(5);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(5);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("kakao:prepare-pc-verification");
    expect(click).toHaveBeenCalledTimes(approved ? 1 : 0);
    if (!approved) expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(10000);
  });

  it("shows verification when the site switches panels using attributes alone", async () => {
    document.body.innerHTML = `
      <div id="progress"><div class="section--device-save"></div></div>
      <div id="manual" hidden><input type="tel"></div>`;
    await loadPage("POE2", verification);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    document.getElementById("progress")!.style.display = "none";
    document.getElementById("manual")!.hidden = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reveals a second user prompt after automatic processing hid the first", async () => {
    document.body.innerHTML = '<input type="tel">';
    await loadPage("POE1", verification);
    document.body.innerHTML = '<div class="section--device-save"></div>';
    await vi.advanceTimersByTimeAsync(1);
    document.body.innerHTML = '<input type="tel">';
    await vi.advanceTimersByTimeAsync(1);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(10000);
    const changes = vi.mocked(ipcRenderer.send).mock.calls
      .filter(([event]) => event === "window-visibility-request")
      .map(([, visible]) => visible);
    expect(changes).toEqual([false, true, false, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("makes stalled verification accessible when automatic processing stops being observed", async () => {
    document.body.innerHTML = '<div class="section--device-save"></div>';
    await loadPage("POE2", verification);
    await vi.advanceTimersByTimeAsync(9999);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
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
    const button = document.querySelector("button")!;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    await loadPage("POE2", "https://security-center.kakaogames.com/verification");
    expect(ipcRenderer.send).toHaveBeenCalledWith("automation:update-timeout", -1, "SecurityCenterHandler");
    expect(vi.mocked(ipcRenderer.send).mock.calls.some(([channel, status]) =>
      channel === "game-status-update" && status === "authenticating")).toBe(true);
    button.classList.add("clicked");
    await vi.advanceTimersByTimeAsync(1);
    const replacement = button.cloneNode(true);
    replacement.addEventListener("click", clicked);
    button.replaceWith(replacement);
    await vi.advanceTimersByTimeAsync(1);
    document.body.innerHTML = '<input type="tel">';
    await vi.advanceTimersByTimeAsync(1);
    expect(clicked).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("signals a login prompt once, without the page text, account or query", async () => {
    document.body.innerHTML = '<button class="popup__link--confirm" disabled>확인</button>';
    const button = document.querySelector("button")!;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    Object.defineProperty(document.body, "innerText", {
      configurable: true,
      value: "로그인이 필요한 서비스입니다. TestNickname",
    });
    try {
      await loadPage("POE2", "https://pubsvc.kakaogames.com/gamestart/poe2.html?key=testSecret");
      document.body.append(document.createElement("span"));
      await vi.advanceTimersByTimeAsync(5);
      expect(clicked).not.toHaveBeenCalled();
      button.disabled = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(clicked).toHaveBeenCalledOnce();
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

  it("waits for a hidden start panel to become available", async () => {
    const { button, started } = addButton();
    const section = document.createElement("section");
    section.hidden = true;
    section.append(button);
    document.body.append(section);
    await loadPage(game);
    expect(started).not.toHaveBeenCalled();
    section.hidden = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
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
