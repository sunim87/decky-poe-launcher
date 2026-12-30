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

async function loadPage(game = "POE2", page?: string, trigger = "GAME_START_" + game, approval: boolean | Promise<boolean> = false) {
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
  it.each(["ACCOUNT_MANUAL_LOGIN", "GAME_START_POE1", "GAME_START_POE2"])(
    "leaves OAuth consent and generic submit buttons to the user during %s",
    async trigger => {
      document.body.innerHTML = '<button class="btn_g" type="submit">전송</button>';
      const click = vi.fn();
      document.body.firstElementChild!.addEventListener("click", click);
      await loadPage("POE2", "https://kauth.kakao.com/oauth/authorize", trigger);
      document.body.innerHTML = '<button class="btn_agree">동의</button>';
      document.body.firstElementChild!.addEventListener("click", click);
      await vi.advanceTimersByTimeAsync(1200);
      expect(click).not.toHaveBeenCalled();
      expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
      expect(ipcRenderer.send).toHaveBeenCalledWith("automation:update-timeout", -1, "KakaoAuthHandler");
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("does not flash a short-lived OAuth redirect during game launch", async () => {
    await loadPage("POE1", "https://kauth.kakao.com/oauth/authorize");
    jsdom.reconfigure({ url: home });
    await vi.advanceTimersByTimeAsync(1300);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });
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
  it.each([
    "https://accounts.kakao.com/login?continue=one-use",
    "https://poe.kakaogames.com/login?state=one-use",
  ])("only reports the need to log in, without passing a redirect from %s to another window", async url => {
    await loadPage("POE1", url, "ACCOUNT_VALIDATION");
    await vi.advanceTimersByTimeAsync(10000);
    const signals = vi.mocked(ipcRenderer.send).mock.calls.filter(([name]) => name === "kakao:login-required");
    expect(signals).toEqual([["kakao:login-required"]]);
  });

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
  it("waits for a CSS-hidden login panel to become visible", async () => {
    document.body.innerHTML = '<div style="display:none"><button class="' + classes + '">카카오 로그인</button></div>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage("POE2", page);
    expect(clicked).not.toHaveBeenCalled();
    document.querySelector("div")!.style.display = "block";
    await vi.advanceTimersByTimeAsync(1);
    expect(clicked).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });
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
  it("does not dismiss or accept an install guide on a changed route after canceling consent", async () => {
    let answer!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { answer = resolve; });
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const original = vi.fn();
    document.querySelector("button")!.addEventListener("click", original);
    await loadPage("POE1", verification, "GAME_START_POE1", pending);
    history.replaceState({}, "", "#phone");
    document.body.innerHTML = '<input type="tel"><div id="starterInstallGuideLayer">' +
      '<button class="popup__link--confirm">설치</button>' +
      '<div class="layer_foot"><a href="#" class="btn_close">닫기</a></div></div>';
    const attempted = vi.fn();
    document.querySelector("a")!.addEventListener("click", attempted);
    document.querySelector("button")!.addEventListener("click", attempted);
    answer(false);
    await vi.advanceTimersByTimeAsync(11000);
    expect(original).not.toHaveBeenCalled();
    expect(attempted).not.toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["during", "after"])("keeps the verification step accessible when the install overlay arrives %s a route change", async when => {
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const shown = () => {
      history.replaceState({}, "", "#phone");
      document.body.innerHTML = '<input type="tel">';
    };
    const confirm = vi.fn(() => { if (when === "during") shown(); });
    document.querySelector("button")!.addEventListener("click", confirm);
    await loadPage("POE2", verification, "GAME_START_POE2", true);
    await vi.advanceTimersByTimeAsync(1);
    if (when === "after") shown();
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    document.body.insertAdjacentHTML("beforeend",
      '<div id="starterInstallGuideLayer"><button class="popup__link--confirm">설치</button>' +
      '<div class="layer_foot"><a href="#" class="btn_close">닫기</a></div></div>');
    const close = vi.fn((event: Event) => event.preventDefault());
    const install = vi.fn();
    document.querySelector("a")!.addEventListener("click", close);
    document.querySelector("button")!.addEventListener("click", install);
    await vi.advanceTimersByTimeAsync(1);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(10000);
    expect(confirm).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["GAME_START_POE2", "ACCOUNT_VALIDATION"])("ignores hidden or disabled simple login accounts during %s", async trigger => {
    document.body.innerHTML = '<ul class="list_easy"><li hidden><a role="button">계정</a></li></ul>';
    const account = document.querySelector("a")!;
    const click = vi.fn();
    account.addEventListener("click", click);
    await loadPage("POE2", "https://accounts.kakao.com/login/simple", trigger);
    account.setAttribute("aria-disabled", "true");
    document.querySelector("li")!.hidden = false;
    await vi.advanceTimersByTimeAsync(5);
    expect(click).not.toHaveBeenCalled();
    account.removeAttribute("aria-disabled");
    await vi.advanceTimersByTimeAsync(10001);
    expect(click).toHaveBeenCalledOnce();
    if (trigger === "ACCOUNT_VALIDATION")
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true, "stalled-login");
    else
      expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true, "stalled-login");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["#checking", "/pc/challenge?step=2", "?step=2"])("reveals a stalled verification route %s without repeating the PC confirmation", async route => {
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const clicked = vi.fn(() => {
      history.replaceState({}, "", route);
      document.body.innerHTML = "<div>연결을 확인해 주세요.</div>";
    });
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage("POE2", verification, "GAME_START_POE2", true);
    await vi.advanceTimersByTimeAsync(11000);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:pc-manual-required");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([["POE1", "init"], ["POE2", "step2"]])("leaves the %s identity check to the user", async (game, step) => {
    document.body.innerHTML = '<button class="popup__link--confirm">확인</button>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage(game, "https://identification.kakaogames.com/cert/kakao/" + step);
    expect(ipcRenderer.send).toHaveBeenCalledWith("automation:update-timeout", -1, "DaumMemberCertHandler");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith("kakao:prepare-pc-verification");
    expect(clicked).not.toHaveBeenCalled();
  });
  it.each([
    "http://identification.kakaogames.com/cert/kakao/init",
    "https://identification.kakaogames.com.example.org/cert/kakao/init",
    "https://identification.kakaogames.com:444/cert/kakao/init",
    "https://user@identification.kakaogames.com/cert/kakao/init",
    "https://identification.kakaogames.com/other",
  ])("does not recognize %s as a Kakao identity check", async url => {
    await loadPage("POE2", url);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("automation:update-timeout", -1, "DaumMemberCertHandler");
  });
  it("keeps a genuine OAuth prompt accessible when only the hash changes", async () => {
    document.body.innerHTML = '<button class="btn_agree">동의</button>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage("POE2", "https://kauth.kakao.com/oauth/authorize");
    history.replaceState({}, "", "#consent");
    await vi.advanceTimersByTimeAsync(1300);
    expect(clicked).not.toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
  });
  it.each(["waiting", "on-click", "late-input", "second-fragment"])("reveals manual verification after a same-document route change (%s)", async when => {
    let answer!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { answer = resolve; });
    const toManual = () => {
      history.replaceState({}, "", "#manual");
      document.body.innerHTML = when === "late-input" || when === "second-fragment" ? "" : '<input type="tel">';
    };
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const clicked = vi.fn(toManual);
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage("POE2", verification, "GAME_START_POE2", pending);
    if (when === "waiting") toManual();
    await vi.advanceTimersByTimeAsync(20000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    answer(when !== "waiting");
    await vi.advanceTimersByTimeAsync(1);
    if (when === "late-input" || when === "second-fragment") {
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
      if (when === "second-fragment") history.replaceState({}, "", "#verify");
      document.body.innerHTML = '<input type="tel">';
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(clicked).toHaveBeenCalledTimes(when === "waiting" ? 0 : 1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(11000);
    expect(vi.getTimerCount()).toBe(0);
  });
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

  it.each(["POE1", "POE2"])("keeps %s PC consent in front beyond both reveal deadlines", async game => {
    let answer!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { answer = resolve; });
    await loadPage(game, verification, "GAME_START_" + game, pending);
    await vi.advanceTimersByTimeAsync(1500);
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">OK</button></div>';
    const click = vi.fn();
    document.querySelector("button")!.addEventListener("click", click);
    await vi.advanceTimersByTimeAsync(20000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    expect(click).not.toHaveBeenCalled();
    answer(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    document.body.innerHTML = '<input type="tel">';
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(11000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("only closes an install guide covering manual verification (%s)", async interactive => {
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    await loadPage("POE2", verification, "GAME_START_POE2", true);
    await vi.advanceTimersByTimeAsync(1);
    document.body.innerHTML = (interactive ? '<input type="tel">' : '') +
      '<div id="starterInstallGuideLayer"><button class="popup__link--confirm">설치</button>' +
      '<div class="layer_foot"><a href="#" class="btn_close">닫기</a></div></div>';
    const close = vi.fn((event: Event) => event.preventDefault());
    const install = vi.fn();
    document.querySelector("a")!.addEventListener("click", close);
    document.querySelector("button")!.addEventListener("click", install);
    await vi.advanceTimersByTimeAsync(1);
    document.body.append(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(11000);
    expect(close).toHaveBeenCalledTimes(interactive ? 1 : 0);
    expect(install).not.toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "replace", "navigate", "history", "timeout"])("handles late PC consent with %s", async reason => {
    let answer!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { answer = resolve; });
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div>';
    const click = vi.fn();
    document.querySelector("button")!.addEventListener("click", click);
    await loadPage("POE2", verification, "GAME_START_POE2", pending);
    await vi.advanceTimersByTimeAsync(30000);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    if (reason === "replace") document.body.innerHTML = '<input type="tel">';
    if (reason === "navigate") jsdom.reconfigure({url: "https://pubsvc.kakaogames.com/gamestart/poe2.html"});
    if (reason === "history") history.pushState({}, "", "/pc/challenge");
    answer(reason !== "cancel");
    await vi.advanceTimersByTimeAsync(11000);
    expect(click).toHaveBeenCalledTimes(reason === "timeout" ? 1 : 0);
    if (reason === "replace") expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:pc-manual-required");
    if (reason === "navigate") expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    else expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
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
    expect(vi.mocked(ipcRenderer.send).mock.calls.filter(([name]) =>
      name === "kakao:pc-manual-required")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves a visible unregistered PC notice for the user", async () => {
    document.body.innerHTML = '<div class="section--device-save"><button class="btn-confirm">확인</button></div><p>지정 PC에 등록되지 않은 PC입니다.</p>';
    await loadPage("POE2", verification);
    await vi.advanceTimersByTimeAsync(10);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:pc-manual-required");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith("kakao:prepare-pc-verification");
    await vi.advanceTimersByTimeAsync(10000);
  });

  it("makes stalled verification accessible when automatic processing stops being observed", async () => {
    document.body.innerHTML = '<div class="section--device-save"></div>';
    await loadPage("POE2", verification);
    await vi.advanceTimersByTimeAsync(9999);
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:pc-manual-required");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("notices an unregistered PC message rendered by an in-place text update", async () => {
    document.body.innerHTML = '<div class="section--device-save">확인 중</div>';
    await loadPage("POE2", verification);
    document.querySelector("div")!.firstChild!.nodeValue = "지정 PC에 등록되지 않은 PC입니다.";
    await vi.advanceTimersByTimeAsync(1);
    expect(ipcRenderer.send).toHaveBeenCalledWith("kakao:pc-manual-required");
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.mocked(ipcRenderer.send).mock.calls.filter(([name]) =>
      name === "kakao:pc-manual-required")).toHaveLength(1);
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

  it("leaves an insecure security center page visible without automation", async () => {
    document.body.innerHTML = '<button class="popup__link--confirm">확인</button>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    await loadPage("POE1", "http://security-center.kakaogames.com/verification");
    await vi.advanceTimersByTimeAsync(1200);
    expect(clicked).not.toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledWith("window-visibility-request", true);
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

  it("recognizes a login prompt inserted by changing only the existing text node", async () => {
    document.body.innerHTML = '<span>대기 중</span><button class="popup__link--confirm">확인</button>';
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    Object.defineProperty(document.body, "innerText", {
      configurable: true,
      get: () => document.querySelector("span")!.textContent,
    });
    try {
      await loadPage("POE1", "https://pubsvc.kakaogames.com/gamestart/poe.html");
      expect(clicked).not.toHaveBeenCalled();
      document.querySelector("span")!.firstChild!.nodeValue = "로그인이 필요한 서비스입니다.";
      await vi.advanceTimersByTimeAsync(30001);
      expect(clicked).toHaveBeenCalledOnce();
      expect(ipcRenderer.send).toHaveBeenCalledWith("automation:login-required");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Reflect.deleteProperty(document.body, "innerText");
    }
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

  it.each([["POE1", false], ["POE1", true], ["POE2", false]] as const)(
    "samples only the synced account before the %s homepage redirects (CSS hidden: %s)", async (game, hidden) => {
      document.body.innerHTML = '<button class="kg-ggb__btn--my-info"><em>private login</em></button>' +
        '<div id="statusBar"><div class="statusItem loggedInStatus"><span class="profile-link"><a>Test#1</a></span></div></div>' +
        '<button id="signupButton" class="btn_start" disabled></button>';
      const button = document.querySelector<HTMLButtonElement>("#signupButton")!;
      if (hidden) button.style.display = "none";
      const start = vi.fn();
      button.addEventListener("click", start);
      await loadPage(game);
      expect(ipcRenderer.send).not.toHaveBeenCalledWith("kakao:pc-home-account", "Test#1");
      button.disabled = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledOnce();
      const calls = vi.mocked(ipcRenderer.send).mock.calls;
      expect(calls.filter(([channel]) => channel === "kakao:pc-home-account")).toEqual([["kakao:pc-home-account", "Test#1"]]);
      expect(JSON.stringify(calls)).not.toContain("private login");
      expect(vi.mocked(ipcRenderer.send).mock.invocationCallOrder[calls.findIndex(c => c[0] === "kakao:pc-home-account")])
        .toBeLessThan(start.mock.invocationCallOrder[0]);
    });

  it("does not use a hidden old profile on a signed-out game homepage", async () => {
    document.body.innerHTML = '<button class="kg-ggb__btn--login">로그인</button>' +
      '<div id="statusBar"><div hidden class="statusItem loggedInStatus"><span class="profile-link"><a>old</a></span></div>' +
      '<div class="row2 loggedOut"><a class="statusItem">로그인</a></div></div>' + startButton;
    await loadPage();
    expect(ipcRenderer.send).toHaveBeenCalledWith("automation:login-required");
    expect(ipcRenderer.send).not.toHaveBeenCalledWith("kakao:pc-home-account", "old");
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

  it.each([1280, 1024, 1281])("uses the PC start control only at the official narrow layout breakpoint (%i)", async width => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
    document.body.innerHTML = '<style>.area_gnb.pc { display:none !important }</style>' +
      '<header class="doc-header"><div class="inner_header"><div class="area_gnb pc">' +
      '<nav id="gnbContent" class="doc-gnb">' + startButton + '</nav></div></div></header>';
    const button = document.querySelector<HTMLButtonElement>(".btn_start")!;
    const started = vi.fn();
    button.addEventListener("click", started);
    button.disabled = true;
    await loadPage();
    expect(started).not.toHaveBeenCalled();
    button.disabled = false;
    button.hidden = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(started).not.toHaveBeenCalled();
    button.hidden = false;
    await vi.advanceTimersByTimeAsync(11000);
    expect(started).toHaveBeenCalledTimes(width <= 1280 ? 1 : 0);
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
  it("closes an intro once even if the daily button is disabled and the start button is late", async () => {
    document.body.innerHTML = introModal;
    document.querySelector<HTMLButtonElement>(".btn_today")!.disabled = true;
    const close = vi.fn();
    document.querySelector(".btn_close")!.addEventListener("click", close);
    await loadPage();
    document.querySelector(".layer_body")!.classList.add("closing");
    await vi.advanceTimersByTimeAsync(1);
    document.body.insertAdjacentHTML("beforeend", startButton);
    const start = vi.fn();
    document.querySelector(".btn_start")!.addEventListener("click", start);
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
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

describe("POE1 homepage start control", () => {
  // Official POE1 markup: an anchor whose inline handler calls kgPoe.launch().
  const anchor =
    '<a id="signupButton" href="#"><span>지금 무료로 플레이하기</span></a>';
  it.each(["display:none", "visibility:hidden", "opacity:0"])(
    "starts from a control hidden by page layout (%s)",
    async (style) => {
      document.body.innerHTML = `<div style="${style}">${anchor}</div>`;
      const started = vi.fn();
      document.querySelector("a")!.addEventListener("click", started);
      await loadPage("POE1");
      await vi.advanceTimersByTimeAsync(11000);
      expect(started).toHaveBeenCalledOnce();
      expect(ipcRenderer.send).not.toHaveBeenCalledWith(
        "kakao:automation-failure",
        expect.anything(),
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["inert", "hidden", "disabled"])("respects %s on the parent of a CSS-hidden button", async attr => {
    document.body.innerHTML = `<div style="display:none" ${attr}>${anchor}</div>`;
    const started = vi.fn();
    document.querySelector("a")!.addEventListener("click", started);
    await loadPage("POE1");
    await vi.advanceTimersByTimeAsync(1);
    expect(started).not.toHaveBeenCalled();
    document.querySelector("div")!.removeAttribute(attr);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("still waits for a layout-hidden control that is disabled", async () => {
    document.body.innerHTML = `<div style="display:none">${anchor}</div>`;
    const button = document.querySelector("a")!;
    button.setAttribute("aria-disabled", "true");
    const started = vi.fn();
    button.addEventListener("click", started);
    await loadPage("POE1");
    expect(started).not.toHaveBeenCalled();
    button.removeAttribute("aria-disabled");
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
  });
  it("does not click a stale hidden copy while the visible POE1 button is disabled", async () => {
    document.body.innerHTML = '<div style="display:none">' + anchor + '</div>' + anchor;
    const [stale, current] = document.querySelectorAll("a");
    current.setAttribute("aria-disabled", "true");
    const clicked = vi.fn();
    const started = vi.fn();
    stale.addEventListener("click", clicked);
    current.addEventListener("click", started);
    await loadPage("POE1");
    expect(clicked).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    current.removeAttribute("aria-disabled");
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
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

  it("skips a stale CSS-hidden copy of the start button", async () => {
    const stale = addButton();
    stale.button.style.visibility = "hidden";
    const current = addButton();
    await loadPage(game);
    expect(stale.started).not.toHaveBeenCalled();
    expect(current.started).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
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
