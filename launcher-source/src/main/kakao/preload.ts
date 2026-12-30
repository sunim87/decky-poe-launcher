import { ipcRenderer } from "electron";

import {
  findKakaoAccountValidationElements,
  getElementText,
} from "./account-validation-dom";
import {
  disabledControl,
  hasVisibleKakaoLoginForm,
  hasVisibleKakaoQrLoginPrompt,
  getSecurityCenterVisibilityState,
  isDaumGameLoginRedirect,
  isVisibleElement,
  type PageVisibilityMode,
  DAUM_GAME_LOGIN_REDIRECT_GRACE_MS,
  SECURITY_CENTER_UNRESOLVED_REVEAL_DELAY_MS,
  shouldRequestVisibilityOnHandlerMatch,
  shouldRevealUnhandledAutomatedPage,
  shouldSignalDaumGameLoginRequired,
  UNHANDLED_PAGE_REVEAL_DELAY_MS,
  USER_REQUIRED_PAGE_REVEAL_DELAY_MS,
} from "./visibility-policy";
import {
  KAKAO_SECURITY_CENTER_URL,
  isKakaoGamesAgreementUrl,
  isKakaoGamesMemberLoginUrl,
  isKakaoLauncherUrl,
  isKakaoMemberUrl,
  isKakaoPoeHomeUrl,
  isKakaoStarterInstallPopupUrl,
} from "../../shared/kakao-url-policy";
import { AppConfig } from "../../shared/types";
import { logger } from "../utils/preload-logger";

// --- Interfaces ---

interface HandlerContext {
  setVisible: (visible: boolean) => void;
  getCurrentUrl: () => string;
}

interface GameSessionContext {
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
}

interface PageHandler {
  name: string;
  description: string;
  /** Condition to activate this handler */
  match: (url: URL) => boolean;
  /** Page-level visibility behavior when the handler matches. */
  visibility?: PageVisibilityMode;
  /** List of trigger contexts this handler is active for. If undefined, active for all. */
  triggeredBy?: string[];
  /**
   * Timeout for this specific page in milliseconds.
   * Set to -1 to disable timeout (e.g. for login pages).
   * Default is 10000ms if not specified.
   */
  timeoutMs?: number;
  /** Main logic execution */
  execute: (context: HandlerContext) => Promise<void> | void;
}

// --- DOM Selectors ---

const SELECTORS = {
  POE2: {
    INTRO_MODAL: "#layerIntro.on",
    BTN_TODAY_CLOSE: ".btn_today",
    BTN_CLOSE_X: ".btn_close",
    BTN_GAME_START: ".btn_start",
  },
  POE1: {
    // Daum POE1 Main Start Button - Updated from domSelectors.ts
    BTN_GAME_START: "#signupButton",
  },
  LAUNCHER: {
    GAME_START_BUTTONS: [
      ".btn-start-game",
      "span.btn_g",
      ".popup__link--confirm",
    ],
    LOGIN_REQUIRED_TEXTS: ["로그인이 필요한 서비스", "로그인 하시겠습니까"],
    BTN_CONFIRM: ".popup__link--confirm",
  },
  SECURITY: {
    CONFIRM_BUTTONS: [
      "a",
      "button",
      "span.btn_g",
      ".popup__link--confirm",
      ".btn-confirm",
    ],
    BTN_DESIGNATED_CONFIRM: ".btn-confirm",
    BTN_POPUP_CONFIRM: ".popup__link--confirm",
    PC_INFO_BTN_ATTR: '[ganame="PC정보수집안내_확인_버튼"]',
  },
  LOGIN_DAUM: {
    BTN_KAKAO_LOGIN: ".login__container--btn-kakao",
    BTN_KAKAO_LEGACY: ".link_kakao_login",
  },
  KAKAO_LOGIN: {
    CHECKBOX_SAVE: 'input[name="saveSignedIn"]',
    QR_CHECKBOX: "#label-staySignedIn",
    QR_INPUT: 'input[name="staySignedIn"]',
    CONTAINER_CHOICE: ".item_choice",
    BTN_LOGIN: 'button[type="submit"], .btn_g',
  },
  KAKAO_SIMPLE: {
    // Select first account in list (target a[role="button"] for semantic click)
    FIRST_ACCOUNT: ".list_easy li:first-child a[role='button']",
  },
  KAKAO_GAMES_MEMBER: {
    BTN_KAKAO_LOGIN: "button.btn-common.btn-type--icon.btn-type__emph3",
    BTN_KAKAO_ICON: ".icon-kakaocapri",
  },
};

// --- Utils ---

// --- Global State ---
let isValidationMode = false;

/**
 * Helper to request visibility with automatic sizing
 */
function requestWindowVisibility(visible: boolean) {
  // Suppress visibility requests if in validation mode and window is not already shown
  if (isValidationMode && visible) {
    logger.log(
      "[Game Window] Background validation mode, auto-show suppressed.",
    );
    return;
  }

  ipcRenderer.send("window-visibility-request", visible);
}

function createVisibilityRequest(context: HandlerContext, description: string) {
  let didRequest = false;

  return (reason: string) => {
    if (didRequest) return;
    didRequest = true;

    logger.log(
      `[Visibility] ${description} requires user attention (${reason}).`,
    );
    context.setVisible(true);
  };
}

function serializeAutomationError(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
    };
  }

  return {
    name: "Error",
    message: String(error),
  };
}

function reportAutomationFailure(handlerName: string, error: unknown) {
  const serialized = serializeAutomationError(error);
  ipcRenderer.send("kakao:automation-failure", {
    errorCode: "KAKAO_AUTOMATION_HANDLER_FAILURE",
    handlerName,
    context: activeGameContext,
    ...serialized,
  });
}

function reportStartButtonTimeout(handlerName: string) {
  const message = `${handlerName} timed out while waiting for the Kakao game start button.`;
  ipcRenderer.send("kakao:automation-failure", {
    errorCode: "KAKAO_START_BUTTON_TIMEOUT",
    handlerName,
    context: activeGameContext,
    name: "Error",
    message,
  });
}

// A fragment change does not load another document or restart the preload.
// It can keep the page eligible for display, never for an automatic click.
function pageWithoutFragment(url: string) {
  return url.split("#", 1)[0];
}

function scheduleStableVisibilityReveal(options: {
  description: string;
  isReady: () => boolean;
  reveal: (reason: string) => void;
  delayMs?: number;
  fallbackToStablePage?: boolean;
}) {
  const initialUrl = window.location.href;
  const delayMs = options.delayMs ?? USER_REQUIRED_PAGE_REVEAL_DELAY_MS;

  const timeoutId = window.setTimeout(() => {
    if (pageWithoutFragment(window.location.href) !== pageWithoutFragment(initialUrl)) {
      logger.log(
        `[Visibility] ${options.description} reveal skipped: URL changed before ${delayMs}ms.`,
      );
      return;
    }

    if (options.isReady()) {
      options.reveal("interactive UI detected after delay");
      return;
    }

    if (options.fallbackToStablePage) {
      options.reveal(`page stayed unresolved for ${delayMs}ms`);
      return;
    }

    logger.log(
      `[Visibility] ${options.description} reveal skipped: interactive UI not detected.`,
    );
  }, delayMs);

  return () => window.clearTimeout(timeoutId);
}

function safeClick(
  element: HTMLElement | null,
  description: string = "element",
) {
  if (!element) return false;

  try {
    logger.log(`[SafeClick] Attempting click on ${description}`);

    // 1. Handle javascript: protocol
    if (
      element instanceof HTMLAnchorElement &&
      element.href.toLowerCase().startsWith("javascript:")
    ) {
      logger.log(
        "[Game Window] Detecting javascript: href, dispatching custom click event.",
      );
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      event.preventDefault();
      element.dispatchEvent(event);

      return true;
    }

    // 2. Native click
    if (typeof element.click === "function") {
      logger.log("[Game Window] Performing native .click()");
      element.click();
      return true;
    }

    // 3. Fallback: Dispatch Event
    logger.log("[Game Window] Native click not function, dispatching event.");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    element.dispatchEvent(event);
    return true;
  } catch {
    logger.error(`[Game Window] safeClick failed on ${description}.`);
    return false;
  }
}

function observeAndInteract(
  checkFn: (obs?: MutationObserver) => boolean,
  timeoutMs: number = 10000,
  onTimeout?: () => void,
  options?: MutationObserverInit,
) {
  if (checkFn()) return;

  logger.log(
    "[Game Window] Target not found immediately. Starting observer...",
  );

  let deadline: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver((_mutations, obs) => {
    if (checkFn(obs) && deadline !== undefined) clearTimeout(deadline);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    ...options,
  });

  if (timeoutMs > 0) {
    deadline = setTimeout(() => {
      observer.disconnect();
      logger.log("[Game Window] Observer timed out.");
      onTimeout?.();
    }, timeoutMs);
  }
}

// Native click() silently ignores disabled buttons. The start page can
// enable one in place, or keep a disabled copy before the active control.
const buttonObserver = {
  attributes: true,
  attributeFilter: ["disabled", "aria-disabled", "hidden", "inert", "class", "style"],
};
// Text nodes can be updated without inserting or removing any children.
const accountObserver = {
  ...buttonObserver,
  characterData: true,
};
function usableButton(button: HTMLElement) {
  return !button.closest(disabledControl) && isVisibleElement(button);
}
function clickHomeStart(button: HTMLElement) {
  // Sample the existing headers once before the homepage redirects.
  const { ggbNickname, statusBarNickname, ggbLoginBtn, statusBarLoginBtn } =
    findKakaoAccountValidationElements(document);
  const id = getElementText(statusBarNickname);
  if (ggbNickname && id && !ggbLoginBtn && !statusBarLoginBtn)
    ipcRenderer.send("kakao:pc-home-account", id);
  else if (!ggbNickname && ggbLoginBtn && !id && statusBarLoginBtn)
    ipcRenderer.send("automation:login-required");
  return safeClick(button, "Game start");
}

function clickEnabledStartButton(selector: string, click: (button: HTMLElement) => boolean = safeClick) {
  for (const button of document.querySelectorAll<HTMLElement>(selector)) {
    if (!usableButton(button)) continue;
    return click(button);
  }
  return false;
}

// --- Handler Implementations ---

// Use a CSS-hidden copy only when the layout has no visible POE1 control.
function clickPoe1HomeStart() {
  let fallback: HTMLElement | undefined;
  let visible = false;
  for (const button of document.querySelectorAll<HTMLElement>(SELECTORS.POE1.BTN_GAME_START)) {
    const disabled = button.closest(disabledControl);
    if (isVisibleElement(button)) {
      if (!disabled) return clickHomeStart(button);
      visible = true;
    } else if (!disabled) fallback ??= button;
  }
  return !visible && !!fallback && clickHomeStart(fallback);
}

/**
 * POE1 Main Page Handler
 * Matches the Kakao PoE1 homepage during a game-start flow.
 */
const PoeMainHandler: PageHandler = {
  name: "PoeMainHandler",
  description: "POE1 Homepage - Game Start",
  match: (url) =>
    isKakaoPoeHomeUrl(url, "POE1") && url.hash.includes("autoStart"),
  triggeredBy: ["GAME_START_POE1"],
  execute: async () => {
    logger.log(`[Handler] Executing ${PoeMainHandler.name}`);

    observeAndInteract(
      (obs) => {
        if (clickPoe1HomeStart()) {
          logger.log("[PoeMainHandler] Clicked POE1 Start Button");
          if (obs) obs.disconnect();
          return true;
        }
        return false;
      },
      10000,
      () => reportStartButtonTimeout(PoeMainHandler.name),
      buttonObserver,
    );
  },
};

/**
 * Account Validation Handler
 * Scans POE1/POE2 homepage for Account ID or Login requirement
 */
const AccountValidationHandler: PageHandler = {
  name: "AccountValidationHandler",
  description: "Account Verification (Hidden Background)",
  match: (url) => isKakaoPoeHomeUrl(url) && isValidationMode,
  triggeredBy: ["ACCOUNT_VALIDATION"],
  execute: async () => {
    logger.log(`[Handler] Executing ${AccountValidationHandler.name}`);

    let isGgbClicked = false;
    let isSyncClicked = false;
    let lastTier1LogTime = 0;

    observeAndInteract((obs) => {
      // --- Tier 1: GGB Check (Daum Auth) ---
      const { ggbNickname, ggbLoginBtn, statusBarNickname, statusBarLoginBtn } =
        findKakaoAccountValidationElements(document);

      if (!ggbNickname) {
        if (ggbLoginBtn && !isGgbClicked) {
          logger.log(
            "[AccountValidationHandler] Tier 1 Error: Not logged in to GGB. Clicking Login.",
          );
          isGgbClicked = safeClick(ggbLoginBtn as HTMLElement, "GGB Login Button");
          return false; // Wait for navigation
        }
        return false;
      }

      // --- Tier 2: StatusBar Check (POE Session Sync) ---
      // Throttle Tier 1 log to once every 5 seconds to reduce noise
      const now = Date.now();
      if (now - lastTier1LogTime > 5000) {
        logger.log(
          "[AccountValidationHandler] Tier 1 Success: GGB Logged in.",
        );
        lastTier1LogTime = now;
      }

      // Found POE Account ID!
      const accountId = getElementText(statusBarNickname);
      if (accountId) {
        logger.log(
          "[AccountValidationHandler] Tier 2 Success: Found POE Account ID.",
        );
        ipcRenderer.send("kakao:account-id-fetched", accountId);
        if (obs) obs.disconnect();
        return true;
      }

      // GGB is logged in, but StatusBar isn't. Need to sync.
      if (statusBarLoginBtn && !isSyncClicked) {
        logger.log(
          "[AccountValidationHandler] Tier 2 Error: StatusBar needs sync. Clicking Login Link.",
        );
        isSyncClicked = safeClick(statusBarLoginBtn as HTMLElement, "StatusBar Login Link");
        return false; // Wait for navigation
      }

      return false;
    }, 10000, undefined, accountObserver);
  },
};

const DaumGameLoginValidationHandler: PageHandler = {
  name: "DaumGameLoginValidationHandler",
  description: "Daum Game Login Redirect (Validation Mode)",
  match: (url) => isDaumGameLoginRedirect(url),
  timeoutMs: -1,
  triggeredBy: ["ACCOUNT_VALIDATION"],
  execute: (ctx) => {
    const initialHref = window.location.href;
    logger.log(
      `[Validator] Detected Daum game login redirect during validation. Waiting ${DAUM_GAME_LOGIN_REDIRECT_GRACE_MS}ms before signalling login-required.`,
    );

    ctx.setVisible(false);

    window.setTimeout(() => {
      if (
        !shouldSignalDaumGameLoginRequired(initialHref, window.location.href)
      ) {
        logger.log(
          "[Validator] Daum login redirect resolved before login-required signal.",
        );
        return;
      }

      ipcRenderer.send("kakao:login-required");
      logger.log("[Validator] Validation stopped at Daum login redirect.");
    }, DAUM_GAME_LOGIN_REDIRECT_GRACE_MS);
  },
};

// The official page switches to a mobile menu at 1280 CSS pixels. Only the
// desktop header contains GAME START, even in our default 1280-wide window.
// This exception is for a requested POE2 start, never login or PC consent.
function clickPoe2HomeStart() {
  if (clickEnabledStartButton(SELECTORS.POE2.BTN_GAME_START, clickHomeStart)) return true;
  if (window.innerWidth > 1280) return false;
  const header = document.querySelector(".doc-header .area_gnb.pc");
  if (!header || getComputedStyle(header).display !== "none") return false;
  const buttons = header.querySelectorAll<HTMLButtonElement>(
    "nav#gnbContent.doc-gnb > button.btn_start[type=button]",
  );
  if (buttons.length !== 1 || buttons[0].closest(disabledControl)) return false;
  const style = getComputedStyle(buttons[0]);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
    return false;
  return clickHomeStart(buttons[0]);
}

const Poe2MainHandler: PageHandler = {
  name: "Poe2MainHandler",
  description: "POE2 Homepage - Intro Modal & Game Start",
  match: (url) =>
    isKakaoPoeHomeUrl(url, "POE2") && url.hash.includes("autoStart"),
  triggeredBy: ["GAME_START_POE2"],
  execute: async () => {
    logger.log(`[Handler] Executing ${Poe2MainHandler.name}`);

    let dismissedIntro: Element | null = null;
    const handleIntroModal = () => {
      const introModal = document.querySelector(SELECTORS.POE2.INTRO_MODAL);
      if (!introModal || dismissedIntro === introModal) return;

      const todayBtn = introModal.querySelector<HTMLElement>(SELECTORS.POE2.BTN_TODAY_CLOSE);
      const closeBtn = introModal.querySelector<HTMLElement>(SELECTORS.POE2.BTN_CLOSE_X);

      // The homepage saves its own daily-dismissal cookie when this is clicked.
      // A closing animation can mutate styles repeatedly before Start appears.
      if (todayBtn && usableButton(todayBtn) && safeClick(todayBtn)) {
        dismissedIntro = introModal;
        logger.log('[Poe2MainHandler] Clicked "Today Close"');
      } else if (closeBtn && usableButton(closeBtn) && safeClick(closeBtn)) {
        dismissedIntro = introModal;
        logger.log('[Poe2MainHandler] Clicked "Close X"');
      }
    };

    // 2. Observer for Button Interactivity
    observeAndInteract(
      (obs) => {
        // Try handling modal first in every mutation cycle if it exists
        handleIntroModal();

        if (clickPoe2HomeStart()) {
          logger.log("[Poe2MainHandler] Clicked POE2 Main Start Button");
          if (obs) obs.disconnect();
          return true;
        }
        return false;
      },
      10000,
      () => reportStartButtonTimeout(Poe2MainHandler.name),
      buttonObserver,
    );
  },
};

// The service may spend several seconds waiting for the sign-in redirect.
const LAUNCHER_CHECK_TIMEOUT_MS = 30000;
const LauncherCheckHandler: PageHandler = {
  name: "LauncherCheckHandler",
  description: "Launcher Init Page (Login Required Check)",
  timeoutMs: LAUNCHER_CHECK_TIMEOUT_MS,
  match: (url) => {
    return (
      isKakaoLauncherUrl(url) &&
      (url.pathname.includes("/gamestart/poe.html") ||
        url.pathname.includes("/gamestart/poe2.html"))
    );
  },
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${LauncherCheckHandler.name}`);
    let reportedLoginPrompt = false;
    observeAndInteract((obs) => {
      const bodyText = document.body.innerText;
      if (
        SELECTORS.LAUNCHER.LOGIN_REQUIRED_TEXTS.some((text) =>
          bodyText.includes(text),
        )
      ) {
        if (!reportedLoginPrompt) {
          reportedLoginPrompt = true;
          ipcRenderer.send("automation:login-required");
          logger.log("[LauncherCheckHandler] Login Required Detected.");
        }
        if (clickEnabledStartButton(SELECTORS.LAUNCHER.BTN_CONFIRM)) {
          if (obs) obs.disconnect();
          return true;
        }
      }
      return false;
    }, LAUNCHER_CHECK_TIMEOUT_MS, undefined, accountObserver);
  },
};

function revealStalledLogin() {
  if (!isValidationMode)
    ipcRenderer.send("window-visibility-request", true, "stalled-login");
}

// These pages suspend the main launch timeout. Leave a stable unresolved
// page accessible, but never show a background account check.
function waitForLoginButton(context: HandlerContext, description: string, click: () => boolean) {
  const cancelReveal = scheduleStableVisibilityReveal({
    description,
    isReady: () => false,
    reveal: createVisibilityRequest(context, description),
    fallbackToStablePage: true,
  });
  observeAndInteract(
    (obs) => {
      if (!click()) return false;
      cancelReveal();
      context.setVisible(false);
      obs?.disconnect();
      // A successful DOM click does not guarantee navigation. Give the
      // redirect time to finish before offering manual recovery once.
      if (!isValidationMode) {
        scheduleStableVisibilityReveal({
          description,
          delayMs: 8000,
          isReady: () => true,
          reveal: revealStalledLogin,
        });
      }
      return true;
    },
    10000,
    () => {
      if (isValidationMode) ipcRenderer.send("kakao:login-required");
    },
    buttonObserver,
  );
}

const DaumLoginHandler: PageHandler = {
  name: "DaumLoginHandler",
  description: "Daum Login Page",
  match: (url) => url.hostname === "logins.daum.net",
  timeoutMs: -1, // No timeout for login
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_VALIDATION", "ACCOUNT_MANUAL_LOGIN"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${DaumLoginHandler.name}`);
    waitForLoginButton(context, "Daum login page", () =>
      clickEnabledStartButton(SELECTORS.LOGIN_DAUM.BTN_KAKAO_LOGIN) ||
      clickEnabledStartButton(SELECTORS.LOGIN_DAUM.BTN_KAKAO_LEGACY),
    );
  },
};

const KakaoLoginHandler: PageHandler = {
  name: "KakaoLoginHandler",
  description: "Kakao Login Page - Auto Check 'Save Login'",
  match: (url) =>
    url.hostname === "accounts.kakao.com" &&
    url.pathname.includes("/login") &&
    !url.pathname.includes("/simple"),
  timeoutMs: -1, // Interaction might be needed
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${KakaoLoginHandler.name}`);

    let hasAutoChecked = false;
    const reveal = createVisibilityRequest(context, "Kakao login page");

    scheduleStableVisibilityReveal({
      description: "Kakao login page",
      isReady: () => hasVisibleKakaoLoginForm(document),
      reveal,
      fallbackToStablePage: true,
    });

    observeAndInteract((observer) => {
      if (hasVisibleKakaoLoginForm(document)) {
        reveal("login input form detected");
      }

      const checkbox = document.querySelector(
        SELECTORS.KAKAO_LOGIN.CHECKBOX_SAVE,
      ) as HTMLInputElement;

      if (checkbox) {
        // 1. Initial Auto-check (Official click to sync state, only ONCE)
        if (!hasAutoChecked) {
          if (!checkbox.checked) {
            logger.log("[KakaoLoginHandler] Performing initial auto-check.");
            checkbox.click();
          }
          hasAutoChecked = true;
        }

        // 2. Setup Warning UI for uncheck action
        const container = (checkbox.closest(".set_login") ||
          checkbox.closest(
            SELECTORS.KAKAO_LOGIN.CONTAINER_CHOICE,
          )) as HTMLElement;

        if (
          container &&
          !container.nextElementSibling?.classList.contains(
            "launcher-warning-msg",
          )
        ) {
          const warningMsg = document.createElement("div");
          warningMsg.className = "launcher-warning-msg";
          warningMsg.style.display = checkbox.checked ? "none" : "block";
          warningMsg.style.width = "100%";
          warningMsg.style.marginTop = "10px";
          warningMsg.style.boxSizing = "border-box";

          const alertBox = document.createElement("div");
          alertBox.style.border = "1px solid #7e6c42";
          alertBox.style.borderRadius = "6px";
          alertBox.style.padding = "12px";
          alertBox.style.backgroundColor = "rgba(126, 108, 66, 0.05)";
          alertBox.style.display = "flex";
          alertBox.style.flexDirection = "column";
          alertBox.style.gap = "6px";

          const sourceLabel = document.createElement("div");
          sourceLabel.innerText = "POE UNOFFICIAL LAUNCHER";
          sourceLabel.style.fontSize = "10px";
          sourceLabel.style.fontWeight = "bold";
          sourceLabel.style.color = "#7e6c42";
          sourceLabel.style.letterSpacing = "0.5px";
          sourceLabel.style.opacity = "0.8";

          const textWrapper = document.createElement("div");
          textWrapper.style.display = "flex";
          textWrapper.style.alignItems = "flex-start";
          textWrapper.style.gap = "8px";

          const warningIcon = document.createElement("span");
          warningIcon.style.display = "flex";
          warningIcon.style.alignItems = "center";
          warningIcon.style.marginTop = "2px";
          warningIcon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" height="14px" viewBox="0 -960 960 960" width="14px" fill="#ff4d4f"><path d="m40-120 440-760 440 760H40Zm138-80h604L480-720 178-200Zm302-40q17 0 28.5-11.5T520-280q0-17-11.5-28.5T480-320q-17 0-28.5 11.5T440-280q0 17 11.5 28.5T480-240Zm-40-120h80v-200h-80v200Zm40-100Z"/></svg>`;

          const text = document.createElement("span");
          text.innerText =
            "간편로그인을 저장하지 않으면 매번 아이디와 패스워드 입력이 필요합니다.";
          text.style.color = "#ff4d4f";
          text.style.fontSize = "12px";
          text.style.lineHeight = "1.5";

          textWrapper.appendChild(warningIcon);
          textWrapper.appendChild(text);
          alertBox.appendChild(sourceLabel);
          alertBox.appendChild(textWrapper);
          warningMsg.appendChild(alertBox);
          container.insertAdjacentElement("afterend", warningMsg);

          checkbox.addEventListener("change", () => {
            warningMsg.style.display = checkbox.checked ? "none" : "block";
          });
        }

        // Keep an already-running observer for tab changes until its deadline.
        return !observer;
      }
      return false;
    });
  },
};

const KakaoQRLoginHandler: PageHandler = {
  name: "KakaoQRLoginHandler",
  description: "Kakao QR Login Page - Auto Check 'Stay Signed In'",
  match: (url) =>
    url.hostname === "accounts.kakao.com" && url.pathname.includes("/qr_login"),
  timeoutMs: -1, // QR login needs time
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${KakaoQRLoginHandler.name}`);

    let hasAutoChecked = false;
    const reveal = createVisibilityRequest(context, "Kakao QR login page");

    scheduleStableVisibilityReveal({
      description: "Kakao QR login page",
      isReady: () => hasVisibleKakaoQrLoginPrompt(document),
      reveal,
      fallbackToStablePage: true,
    });

    observeAndInteract((observer) => {
      if (hasVisibleKakaoQrLoginPrompt(document)) {
        reveal("QR login prompt detected");
      }

      const checkboxLabel = document.querySelector(
        SELECTORS.KAKAO_LOGIN.QR_CHECKBOX,
      ) as HTMLElement;
      // In QR login, the checkbox is often an input inside or linked to a label
      const checkboxInput = document.querySelector(
        SELECTORS.KAKAO_LOGIN.QR_INPUT,
      ) as HTMLInputElement;

      if (checkboxLabel && checkboxInput) {
        // 1. Initial Auto-check - Must click the LABEL (#label-staySignedIn) as requested
        if (!hasAutoChecked) {
          if (!checkboxInput.checked) {
            logger.log(
              "[KakaoQRLoginHandler] Performing initial auto-check on label.",
            );
            checkboxLabel.click();
          }
          hasAutoChecked = true;
        }

        // 2. Setup Warning UI (Reuse style from KakaoLoginHandler)
        const container = checkboxLabel.closest(".item_choice") as HTMLElement;

        if (
          container &&
          !container.nextElementSibling?.classList.contains(
            "launcher-warning-msg",
          )
        ) {
          const warningMsg = document.createElement("div");
          warningMsg.className = "launcher-warning-msg";
          warningMsg.style.display = checkboxInput.checked ? "none" : "block";
          warningMsg.style.width = "100%";
          warningMsg.style.marginTop = "10px";
          warningMsg.style.boxSizing = "border-box";
          warningMsg.style.clear = "both"; // Force down as parent has flex

          const alertBox = document.createElement("div");
          alertBox.style.border = "1px solid #7e6c42";
          alertBox.style.borderRadius = "6px";
          alertBox.style.padding = "12px";
          alertBox.style.backgroundColor = "rgba(126, 108, 66, 0.05)";
          alertBox.style.display = "flex";
          alertBox.style.flexDirection = "column";
          alertBox.style.gap = "6px";
          alertBox.style.minWidth = "280px"; // Ensure enough width isn't squeezed

          const sourceLabel = document.createElement("div");
          sourceLabel.innerText = "POE UNOFFICIAL LAUNCHER";
          sourceLabel.style.fontSize = "10px";
          sourceLabel.style.fontWeight = "bold";
          sourceLabel.style.color = "#7e6c42";
          sourceLabel.style.letterSpacing = "0.5px";
          sourceLabel.style.opacity = "0.8";

          const textWrapper = document.createElement("div");
          textWrapper.style.display = "flex";
          textWrapper.style.alignItems = "flex-start";
          textWrapper.style.gap = "8px";

          const warningIcon = document.createElement("span");
          warningIcon.style.display = "flex";
          warningIcon.style.alignItems = "center";
          warningIcon.style.marginTop = "2px";
          warningIcon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" height="14px" viewBox="0 -960 960 960" width="14px" fill="#ff4d4f"><path d="m40-120 440-760 440 760H40Zm138-80h604L480-720 178-200Zm302-40q17 0 28.5-11.5T520-280q0-17-11.5-28.5T480-320q-17 0-28.5 11.5T440-280q0 17 11.5 28.5T480-240Zm-40-120h80v-200h-80v200Zm40-100Z"/></svg>`;

          const text = document.createElement("span");
          text.innerText =
            "간편로그인을 저장하지 않으면 매번 아이디와 패스워드 입력이 필요합니다.";
          text.style.color = "#ff4d4f";
          text.style.fontSize = "12px";
          text.style.lineHeight = "1.5";

          textWrapper.appendChild(warningIcon);
          textWrapper.appendChild(text);
          alertBox.appendChild(sourceLabel);
          alertBox.appendChild(textWrapper);
          warningMsg.appendChild(alertBox);

          // Layout optimization: check if parent is flex
          const parent = container.parentElement;
          if (parent && window.getComputedStyle(parent).display === "flex") {
            // If parent is horizontal flex, we need to handle layout
            warningMsg.style.flexBasis = "100%";
          }

          container.insertAdjacentElement("afterend", warningMsg);

          checkboxInput.addEventListener("change", () => {
            warningMsg.style.display = checkboxInput.checked ? "none" : "block";
          });

          // Also listen for clicks on label since that's how it's often toggled
          checkboxLabel.addEventListener("click", () => {
            // Delay to let the input state update
            setTimeout(() => {
              warningMsg.style.display = checkboxInput.checked
                ? "none"
                : "block";
            }, 100);
          });
        }

        return !observer;
      }
      return false;
    });
  },
};

const KakaoSimpleLoginHandler: PageHandler = {
  name: "KakaoSimpleLoginHandler",
  description: "Kakao Simple Login Page - Auto Click First Account",
  timeoutMs: -1,
  match: (url) =>
    url.hostname === "accounts.kakao.com" &&
    url.pathname.includes("/login/simple"),
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_VALIDATION"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${KakaoSimpleLoginHandler.name}`);
    waitForLoginButton(context, "Kakao simple login", () =>
      clickEnabledStartButton(SELECTORS.KAKAO_SIMPLE.FIRST_ACCOUNT),
    );
  },
};

const KakaoGamesMemberLoginHandler: PageHandler = {
  name: "KakaoGamesMemberLoginHandler",
  description: "Kakao Games Member Login - Auto Click Kakao Login",
  match: (url) => isKakaoGamesMemberLoginUrl(url),
  timeoutMs: -1,
  triggeredBy: [
    "GAME_START_POE1",
    "GAME_START_POE2",
    "ACCOUNT_VALIDATION",
    "ACCOUNT_MANUAL_LOGIN",
  ],
  execute: (context) => {
    logger.log(`[Handler] Executing ${KakaoGamesMemberLoginHandler.name}`);

    waitForLoginButton(context, "Kakao Games login page", () => {
      if (clickEnabledStartButton(SELECTORS.KAKAO_GAMES_MEMBER.BTN_KAKAO_LOGIN))
        return true;
      const kakaoLoginButton = Array.from(document.querySelectorAll("button")).find(
        (button) => {
          if (!usableButton(button)) return false;
          const text = button.textContent?.replace(/\s+/g, " ").trim() ?? "";
          return (
            text.includes("카카오 로그인") ||
            Boolean(
              button.querySelector(SELECTORS.KAKAO_GAMES_MEMBER.BTN_KAKAO_ICON),
            )
          );
        },
      );
      return safeClick(kakaoLoginButton ?? null, "Kakao Games Login");
    });
  },
};

const KakaoGamesAgreementHandler: PageHandler = {
  name: "KakaoGamesAgreementHandler",
  description: "Kakao Games Agreement Page",
  match: (url) => isKakaoGamesAgreementUrl(url),
  visibility: "user-required",
  timeoutMs: -1,
  triggeredBy: [
    "GAME_START_POE1",
    "GAME_START_POE2",
    "ACCOUNT_VALIDATION",
    "ACCOUNT_MANUAL_LOGIN",
  ],
  execute: () => {
    logger.log(`[Handler] Executing ${KakaoGamesAgreementHandler.name}`);
  },
};

const KakaoAuthHandler: PageHandler = {
  name: "KakaoAuthHandler",
  description: "Kakao OAuth Consent",
  timeoutMs: -1,
  match: (url) =>
    url.hostname === "kauth.kakao.com" &&
    url.pathname.includes("/oauth/authorize"),
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${KakaoAuthHandler.name}`);
    // Existing sessions can redirect automatically. Leave any consent or
    // account choice on the remaining page to the user.
    scheduleStableVisibilityReveal({
      description: "Kakao OAuth consent",
      isReady: () => true,
      reveal: () => context.setVisible(true),
    });
  },
};

// 해당 페이지는 동일한 URL에서 다른 페이지를 표시 하는 경우가 있음 (문자 인증, MOTP 등)
// 따라서 timeoutMs를 -1로 설정하고 observeAndInteract에서 일정 시간이 지나면 오류 없이 화면을 보여주도록 한다.
const SecurityCenterHandler: PageHandler = {
  name: "SecurityCenterHandler",
  description: "Security Center / Designated PC",
  match: (url) => url.href.startsWith(KAKAO_SECURITY_CENTER_URL),
  timeoutMs: -1,
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: (context) => {
    logger.log(`[Handler] Executing ${SecurityCenterHandler.name}`);
    ipcRenderer.send("game-status-update", "authenticating", activeGameContext);

    // The same document can switch from manual input to device collection
    // and back. Only send visibility changes, including a second reveal.
    let visible = false;
    const show = (next: boolean) => {
      if (visible === next) return;
      visible = next;
      context.setVisible(next);
    };

    let delayTimeoutId: number | undefined;
    const clearDelayedReveal = () => {
      window.clearTimeout(delayTimeoutId);
      delayTimeoutId = undefined;
    };

    // A re-render can replace the button itself. Keep observing for user
    // prompts without repeating the page's confirmation on a new element.
    let clickedPcInfo = false;
    let manualReported = false;
    const requireManual = () => {
      if (manualReported) return;
      manualReported = true;
      ipcRenderer.send("kakao:pc-manual-required");
    };
    const verificationState = () => {
      const state = getSecurityCenterVisibilityState(document);
      if (state === "user-required") requireManual();
      return state;
    };
    let clickedPopup = false;
    let dismissedGuide = false;
    const verificationPage = location.href;
    const findButton = (selector: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)).find(usableButton);
    const pcButton = () =>
      findButton(SELECTORS.SECURITY.PC_INFO_BTN_ATTR) ??
      findButton(".section--device-save " + SELECTORS.SECURITY.BTN_DESIGNATED_CONFIRM);
    const guide = () => {
      const layer = document.getElementById("starterInstallGuideLayer");
      return layer && isVisibleElement(layer) ? layer : null;
    };
    // History changes can replace the phone panel without loading a new document.
    // Never reuse consent or click a confirmation on the replacement route.
    let manualRoute = false;
    const observePage = () => observeAndInteract(
      (observer) => {
        if (location.href !== verificationPage) {
          manualRoute = true;
          clearDelayedReveal();
          if (!location.href.startsWith(KAKAO_SECURITY_CENTER_URL)) {
            observer?.disconnect();
            return true;
          }
        }
        const state = verificationState();
        const installer = guide();
        if (state === "user-required" || (installer && !manualRoute)) {
          clearDelayedReveal();
          // Only dismiss the site's own install overlay after it has already
          // presented a separate manual verification step. Never accept it.
          if (installer && clickedPcInfo && !dismissedGuide && state === "user-required" &&
              !installer.querySelector("input, form, iframe")) {
            const close = installer.querySelector<HTMLElement>('.layer_foot a.btn_close[href="#"]');
            if (close && usableButton(close) && close.textContent?.trim() === "닫기") {
              dismissedGuide = true;
              safeClick(close, "Close stale starter guide");
            }
          }
          show(true);
          return false;
        }
        if (manualRoute) return false;

        const progress = state === "auto-progress";
        if (progress && !clickedPcInfo) {
          const button = pcButton();
          if (button) {
            // The native dialog owns focus. End this observation cycle so
            // neither the 8s fallback nor the 10s deadline can steal it.
            observer?.disconnect();
            clearDelayedReveal();
            show(false);
            void ipcRenderer.invoke("kakao:prepare-pc-verification").then(approved => {
              if (location.href !== verificationPage) return observePage();
              if (verificationState() !== "auto-progress" || approved !== true || guide() ||
                  !button.isConnected || pcButton() !== button ||
                  !safeClick(button, "PC Info Button")) {
                show(true);
                return;
              }
              // Start a fresh observation budget after consent, even when
              // the user left the native prompt open for several minutes.
              clickedPcInfo = true;
              observePage();
            }).catch(() => {
              if (location.href === verificationPage) show(true);
              else observePage();
            });
            return true;
          }
        }
        if (!clickedPopup && !clickedPcInfo && !progress) {
          const button = findButton(SELECTORS.SECURITY.BTN_POPUP_CONFIRM);
          if (button) clickedPopup = safeClick(button, "Generic Popup Confirm");
        }
        if (progress || clickedPopup) {
          clearDelayedReveal();
          show(false);
        } else if (!visible && delayTimeoutId === undefined) {
          delayTimeoutId = window.setTimeout(() => {
            delayTimeoutId = undefined;
            show(verificationState() !== "auto-progress");
          }, SECURITY_CENTER_UNRESOLVED_REVEAL_DELAY_MS);
        }
        return false;
      },
      10000,
      () => {
        clearDelayedReveal();
        if (location.href.startsWith(KAKAO_SECURITY_CENTER_URL)) {
          requireManual();
          show(true);
        }
      },
      accountObserver,
    );
    observePage();
  },
};

const LauncherCompletionHandler: PageHandler = {
  name: "LauncherCompletionHandler",
  description: "Launcher Completion / Game Launch Confirmed",
  match: (url) =>
    isKakaoLauncherUrl(url) && url.pathname.includes("/completed.html"),
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${LauncherCompletionHandler.name}`);
    ipcRenderer.send("game-status-update", "ready", activeGameContext);

    observeAndInteract((obs) => {
      for (const sel of SELECTORS.LAUNCHER.GAME_START_BUTTONS) {
        if (clickEnabledStartButton(sel)) {
          if (obs) obs.disconnect();
          return true;
        }
      }
      return false;
    }, 10000, undefined, buttonObserver);
  },
};

const StarterInstallPopupHandler: PageHandler = {
  name: "StarterInstallPopupHandler",
  description: "Kakao Games Starter Install Popup",
  match: (url) => isKakaoStarterInstallPopupUrl(url),
  visibility: "user-required",
  timeoutMs: -1, // Installation takes time
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${StarterInstallPopupHandler.name}`);
  },
};

// --- Handler Registry ---

// --- Additional Visibility Handlers (from shared/visibility.ts) ---
const DaumMemberCertHandler: PageHandler = {
  name: "DaumMemberCertHandler",
  description: "Daum Member Certification",
  match: (url) =>
    (isKakaoMemberUrl(url) && url.pathname.includes("/cert/kakao/init")) ||
    url.href.startsWith("https://identification.kakaogames.com/cert/kakao/"),
  visibility: "user-required",
  timeoutMs: -1, // Certification needs user action
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${DaumMemberCertHandler.name}`);
  },
};

const KCBAuthHandler: PageHandler = {
  name: "KCBAuthHandler",
  description: "KCB Authentication",
  match: (url) => url.hostname === "safe.ok-name.co.kr",
  visibility: "user-required",
  timeoutMs: -1, // KCB Auth needs user action
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${KCBAuthHandler.name}`);
  },
};

const KCBCardAuthHandler: PageHandler = {
  name: "KCBCardAuthHandler",
  description: "KCB Card Authentication",
  match: (url) => url.hostname === "card.ok-name.co.kr",
  visibility: "user-required",
  timeoutMs: -1, // Card Auth needs user action
  triggeredBy: ["GAME_START_POE1", "GAME_START_POE2"],
  execute: () => {
    logger.log(`[Handler] Executing ${KCBCardAuthHandler.name}`);
  },
};

/**
 * KakaoLoginValidationHandler
 * Handles the login page redirect during background validation.
 * The redirect belongs only to the background validation window.
 */
const KakaoLoginValidationHandler: PageHandler = {
  name: "KakaoLoginValidationHandler",
  description: "Kakao Login Page (Validation Mode)",
  match: (url) =>
    url.hostname === "accounts.kakao.com" && url.pathname.includes("/login"),
  triggeredBy: ["ACCOUNT_VALIDATION"],
  execute: (ctx) => {
    logger.log("[Validator] Detected login redirect during validation.");

    // Explicitly hide just in case
    ctx.setVisible(false);

    ipcRenderer.send("kakao:login-required");

    // Stop validation since user interaction is needed
    logger.log("[Validator] Validation stuck at Login. Signalling failure.");
  },
};

/**
 * KakaoManualValidationHandler
 * Detects login success on homepage during manual login and hides window.
 */
const KakaoManualValidationHandler: PageHandler = {
  name: "KakaoManualValidationHandler",
  description: "Manual Login Success Detector",
  match: (url) => isKakaoPoeHomeUrl(url) && !url.hash.includes("autoStart"),
  triggeredBy: ["ACCOUNT_MANUAL_LOGIN"],
  execute: (ctx) => {
    // A signed-out header can appear before the account information loads.
    let clicked = false;
    observeAndInteract((observer) => {
      const { ggbNickname, statusBarNickname, ggbLoginBtn } =
        findKakaoAccountValidationElements(document);
      if (getElementText(ggbNickname) || getElementText(statusBarNickname)) {
        observer?.disconnect();
        ctx.setVisible(false);
        ipcRenderer.send("account:manual-login-complete");
        return true;
      }
      if (!clicked && ggbLoginBtn) {
        clicked = safeClick(ggbLoginBtn as HTMLElement, "GGB Login Button");
      }
      // A login popup may update its opener without replacing the document.
      return false;
    }, 10000, revealStalledLogin, accountObserver);
  },
};

const HANDLERS: PageHandler[] = [
  KakaoSimpleLoginHandler, // Priority 1: Automated account selection (matches /login/simple)
  KakaoQRLoginHandler, // Priority 2: QR Login auto-check
  KakaoAuthHandler, // Priority 3: Interactive OAuth consent
  KakaoGamesMemberLoginHandler,
  KakaoGamesAgreementHandler,
  KakaoLoginValidationHandler, // Priority 3: Roadblock/Failure capture for other /login pages
  KakaoManualValidationHandler, // Success Detector for manual mode
  DaumGameLoginValidationHandler,
  AccountValidationHandler,
  PoeMainHandler,
  Poe2MainHandler,
  LauncherCheckHandler,
  DaumLoginHandler,
  KakaoLoginHandler,
  // Starter installation popups share the security center host.
  StarterInstallPopupHandler,
  SecurityCenterHandler,
  LauncherCompletionHandler,
  DaumMemberCertHandler,
  KCBAuthHandler,
  KCBCardAuthHandler,
];

// --- Core Dispatcher ---

async function dispatchPageLogic(triggerContext?: string) {
  const currentUrl = new URL(window.location.href);

  // If triggerContext not provided (rare), fetch it
  if (!triggerContext) {
    triggerContext = await ipcRenderer.invoke("account:get-trigger-context");
  }
  logger.log(`[Game Window] Trigger Context: ${triggerContext || "NONE"}`);

  for (const handler of HANDLERS) {
    if (handler.match(currentUrl)) {
      // 0. Filter by Trigger Context (Isolation)
      if (handler.triggeredBy && triggerContext) {
        if (!handler.triggeredBy.includes(triggerContext)) {
          logger.log(
            `[Game Window] Handler ${handler.name} skipped: Context mismatch (${triggerContext}).`,
          );
          continue;
        }
      } else if (handler.triggeredBy && !triggerContext) {
        // Handler requires a context, but none provided
        logger.log(
          `[Game Window] Handler ${handler.name} skipped: Missing required context.`,
        );
        continue;
      }
      // Note: If handler.triggeredBy is undefined, it's global.

      logger.log(`[Game Window] Matched Handler: ${handler.name}`);

      // 1. Check Visibility Requirement
      const shouldShowOnMatch = shouldRequestVisibilityOnHandlerMatch(
        handler.visibility,
        isValidationMode,
      );

      if (shouldShowOnMatch) {
        logger.log(
          `[Game Window] Visibility required by ${handler.name}. Requesting show...`,
        );
        requestWindowVisibility(true);
      } else {
        // [Refinement] Explicitly un-force if not required (always un-force if in validation mode)
        requestWindowVisibility(false);
      }

      // 2. Execute Handler with Context
      try {
        const context: HandlerContext = {
          setVisible: (visible: boolean) => {
            requestWindowVisibility(visible);
          },
          getCurrentUrl: () => window.location.href,
        };
        await handler.execute(context);
      } catch (e) {
        reportAutomationFailure(handler.name, e);
        return;
      }

      // 3. Update Timeout in Main Process
      const timeout =
        handler.timeoutMs !== undefined ? handler.timeoutMs : 10000;

      if (isValidationMode) {
        // Only interactive logins may pause indefinitely. A hidden account
        // check must still expire if its click never triggers navigation.
        ipcRenderer.send("account:update-timeout", 10000);
      } else {
        ipcRenderer.send("automation:update-timeout", timeout, handler.name);
      }
      return;
    }
  }

  // [New] Exceptional UI capture: Force show and log error if no handler matches during game start.
  // This ensures that unexpected pages (maintenance, extra redirects) are visible to the user.
  if (shouldRevealUnhandledAutomatedPage(triggerContext, currentUrl.href)) {
    const initialHref = currentUrl.href;

    logger.warn(
      `[Game Window] Unhandled page candidate during automated flow. Waiting ${UNHANDLED_PAGE_REVEAL_DELAY_MS}ms before showing.`,
    );

    window.setTimeout(() => {
      if (window.location.href !== initialHref) {
        logger.log(
          "[Game Window] Unhandled page reveal skipped: URL changed.",
        );
        return;
      }

      logger.error(
        "[Game Window] UNHANDLED PAGE DETECTED during automated flow.",
      );
      // Explicitly bypass local visibility helpers and force main process to show
      ipcRenderer.send("window-visibility-request", true);
    }, UNHANDLED_PAGE_REVEAL_DELAY_MS);
  }
}

// Context State
let activeGameContext: GameSessionContext | null = null;

// Load persisted context
try {
  // Safe Storage Check
  const stored =
    typeof window !== "undefined" && window.sessionStorage
      ? sessionStorage.getItem("activeGameContext")
      : null;

  if (stored) {
    activeGameContext = JSON.parse(stored);
    logger.log("[Game Window] Restored Context from SessionStorage.");
  }
} catch {
  logger.warn("[Game Window] SessionStorage access denied or failed.");
}

// --- IPC Listeners ---

ipcRenderer.on("execute-game-start", (_event, context: GameSessionContext) => {
  logger.log('[Game Window] IPC "execute-game-start" RECEIVED!');
  if (context && context.gameId && context.serviceId) {
    activeGameContext = context;
    try {
      if (typeof window !== "undefined" && window.sessionStorage) {
        sessionStorage.setItem("activeGameContext", JSON.stringify(context));
      }
    } catch {
      logger.warn("[Game Window] Failed to persist context to SessionStorage.");
    }
  }
});

// --- Initialization ---

window.addEventListener("DOMContentLoaded", async () => {
  logger.log("[Game Window] DOMContentLoaded");

  // 1. Fetch navigation purpose from Main process
  const triggerContext = await ipcRenderer.invoke(
    "account:get-trigger-context",
  );

  // 2. Derive validation mode from context (Immutable for this window's life)
  isValidationMode = triggerContext === "ACCOUNT_VALIDATION";

  if (isValidationMode) {
    logger.log("[Game Window] Background validation mode ACTIVE.");
  }

  dispatchPageLogic(triggerContext);
});

logger.log("[Game Window] Preload Loaded");
