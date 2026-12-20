/**
 * [SteamDeck] 게임패드로 런처 UI를 조작하기 위한 포커스 내비게이션.
 *
 * 게임패드가 연결되면 활성화된다:
 * - D패드 / 왼쪽 스틱: 방향 기반 포커스 이동 (공간 내비게이션)
 * - A (버튼 0): 포커스된 요소 클릭
 * - B (버튼 1): Escape (모달 닫기)
 * - LB/RB (버튼 4/5): Tab 순서 앞/뒤 이동
 *
 * 스팀덱 게임 모드에서 Steam Input 기본 템플릿이 컨트롤러를 XInput
 * 게임패드로 노출하면 Chromium Gamepad API로 잡힌다. (마우스 템플릿을
 * 쓰는 경우에는 트랙패드 마우스로 그대로 조작하면 된다)
 */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]',
].join(", ");

const STICK_THRESHOLD = 0.6;
const MOVE_REPEAT_MS = 220;
const MODAL_SELECTOR = [
  '[aria-modal="true"]',
  "dialog[open]",
  ".settings-overlay",
  ".confirm-overlay",
  ".confirm-modal-overlay",
  ".alias-dialog-overlay",
  ".changelog-overlay",
  ".notice-overlay",
  ".font-catalog-overlay",
  ".font-modal-overlay",
  ".fds-overlay",
  ".fds-confirm-overlay",
  ".import-wizard-overlay",
  ".forced-repair-overlay",
  ".game-path-modal-overlay",
  ".game-path-confirm-overlay",
  ".custom-dropdown-list",
  ".custom-select-list",
  ".onboarding-modal-overlay",
  ".patch-fix-modal-overlay",
  ".patch-reservation-modal-overlay",
  ".update-modal-overlay",
].join(", ");
const CANCEL_SELECTOR = [
  "[data-gamepad-cancel]",
  ".alias-btn-cancel",
  ".changelog-close-x",
  ".notice-close-x",
  ".settings-close-btn-inline",
  ".catalog-close-btn",
  ".font-close-x",
  ".fds-close-x",
  ".close-wizard-btn",
  ".btn-close-icon",
  ".btn-cancel",
  ".cancel-btn",
  ".confirm-btn.cancel",
  ".fds-btn.secondary",
  ".btn-update-secondary",
].join(", ");

const BUTTON_A = 0;
const BUTTON_B = 1;
const BUTTON_LB = 4;
const BUTTON_RB = 5;
const BUTTON_DPAD_UP = 12;
const BUTTON_DPAD_DOWN = 13;
const BUTTON_DPAD_LEFT = 14;
const BUTTON_DPAD_RIGHT = 15;

let rafId: number | null = null;
let lastMoveAt = 0;
let resuming = new URLSearchParams(window.location.search).get("resume") === "1";
const prevPressed = new Map<number, boolean[]>();
let nativePad: { buttons: boolean[]; axes: number[] } | null = null;

const isVisible = (el: HTMLElement): boolean => {
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2 || el.closest("[inert], [hidden]"))
    return false;
  const style = window.getComputedStyle(el);
  return style.visibility === "visible" && style.display !== "none";
};

const getActiveModal = (): HTMLElement | undefined => {
  // Compare siblings first. A confirmation's local z-index can be much lower
  // than the Settings overlay behind its parent dialog.
  const modals = Array.from(document.querySelectorAll<HTMLElement>(MODAL_SELECTOR))
    .filter(isVisible);
  const layer = (el: HTMLElement) => Number(window.getComputedStyle(el).zIndex) || 0;
  let top: HTMLElement | undefined;
  while (true) {
    let next: HTMLElement | undefined;
    for (const modal of modals) {
      const parent = modal.parentElement?.closest<HTMLElement>(MODAL_SELECTOR);
      if ((parent ?? undefined) !== top) continue;
      if (!next || layer(modal) >= layer(next)) next = modal;
    }
    if (!next) return top;
    top = next;
  }
};

const getVisibleFocusables = (
  root = getActiveModal() ?? document.body,
): HTMLElement[] => {
  if (!root) return [];

  return Array.from(
    root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => {
    return (
      isVisible(el) &&
      !el.matches(':disabled, [aria-disabled="true"]') &&
      el.tabIndex >= 0
    );
  });
};

/** 현재 포커스에서 (dx, dy) 방향으로 가장 가까운 요소로 포커스 이동 */
const moveFocus = (dx: number, dy: number): void => {
  const candidates = getVisibleFocusables();
  if (candidates.length === 0) return;

  const active =
    document.activeElement instanceof HTMLElement &&
    candidates.includes(document.activeElement)
      ? document.activeElement
      : (candidates.find((el) => el.matches(".main-start__link")) ??
        candidates[0]);

  const cur = active.getBoundingClientRect();
  const cx = cur.left + cur.width / 2;
  const cy = cur.top + cur.height / 2;

  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  let bestOffset = Infinity;
  let bestAligned = false;

  for (const el of candidates) {
    if (el === active) continue;
    const rect = el.getBoundingClientRect();
    const vx = rect.left + rect.width / 2 - cx;
    const vy = rect.top + rect.height / 2 - cy;

    // 이동 방향 성분이 양수인 (앞쪽에 있는) 요소만 후보
    const along = vx * dx + vy * dy;
    if (along <= 0) continue;

    // 방향에서 벗어난 정도에 페널티를 줘서 직관적인 이동을 만든다
    const offset = Math.abs(vx * dy - vy * dx);
    const crossSpan = dx ? cur.height + rect.height : cur.width + rect.width;
    const gap = Math.max(0, offset - crossSpan / 2);
    const score = along + gap * 2.5;
    const aligned = dx !== 0 && offset < crossSpan / 2;

    if (
      (aligned && !bestAligned) ||
      (aligned === bestAligned &&
        (score < bestScore || (score === bestScore && offset < bestOffset)))
    ) {
      bestScore = score;
      bestOffset = offset;
      bestAligned = aligned;
      best = el;
    }
  }

  if (best) {
    best.focus();
    best.scrollIntoView({ block: "nearest" });
  } else {
    active.focus();
  }
};

const moveFocusSequential = (delta: 1 | -1, root?: HTMLElement): void => {
  const candidates = getVisibleFocusables(root);
  if (candidates.length === 0) return;

  const active =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const index = active ? candidates.indexOf(active) : -1;
  const next =
    candidates[
      index < 0
        ? delta > 0
          ? 0
          : candidates.length - 1
        : (index + delta + candidates.length) % candidates.length
    ];
  next.focus();
  next.scrollIntoView?.({ block: "nearest" });
};

const clickFocused = (): void => {
  const modal = getActiveModal();
  const candidates = getVisibleFocusables(modal ?? document.body);
  const active = document.activeElement;
  if (active instanceof HTMLElement && candidates.includes(active)) {
    active.click();
    return;
  }
  const initial = modal
    ? candidates[0]
    : candidates.find((el) => el.matches(".main-start__link"));
  if (initial) {
    initial.focus();
    if (!modal) initial.click();
  }
};

const sendEscape = (): void => {
  const modal = getActiveModal();
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    code: "Escape",
    keyCode: 27,
    bubbles: true,
    cancelable: true,
  });
  const focused = document.activeElement;
  const target =
    modal && !modal.contains(focused) ? modal : (focused ?? document.body);
  target.dispatchEvent(event);
};

// Run after React so a menu can consume Escape before the containing dialog.
// Some dialogs open asynchronously with keyboard focus still on Game Start.
const handleNavigationKey = (event: KeyboardEvent): void => {
  if (document.hidden || event.defaultPrevented || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey) return;
  const activate = event.key === "Enter" || event.key === " ";
  if (!activate && event.key !== "Tab" && event.key !== "Escape") return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const modal = getActiveModal();
  if (modal && event.key === "Escape") {
    event.preventDefault();
    if (event.repeat) return;
    if (!modal.contains(target)) {
      sendEscape();
      return;
    }
    const actions = getVisibleFocusables(modal);
    const cancel = actions.find((el) => el.hasAttribute("data-gamepad-cancel")) ??
      actions.find((el) => el.matches(CANCEL_SELECTOR));
    cancel?.click();
  } else if (modal && event.key === "Tab") {
    event.preventDefault();
    moveFocusSequential(event.shiftKey ? -1 : 1, modal);
  } else if (activate && modal && !modal.contains(target)) {
    event.preventDefault();
    getVisibleFocusables(modal)[0]?.focus();
  } else if (activate && target.matches('img[role="button"], div[role="button"]')) {
    event.preventDefault();
    if (!event.repeat && target.tabIndex >= 0 &&
        !target.matches('[aria-disabled="true"]') && isVisible(target)) {
      target.click();
    }
  }
};

const ensureFocusStyle = (): void => {
  if (document.getElementById("gamepad-nav-style")) return;
  const style = document.createElement("style");
  style.id = "gamepad-nav-style";
  style.textContent = `
    body.gamepad-nav *:focus {
      outline: 3px solid #d4a017 !important;
      outline-offset: 2px !important;
    }
  `;
  document.head.appendChild(style);
};

let browserEnabled = false;
const pollGamepads = (): void => {
  rafId = null;
  if (document.hidden || (!nativePad && !browserEnabled)) return;
  const pads = nativePad
    ? [
        {
          connected: true,
          index: -1,
          buttons: nativePad.buttons.map((pressed) => ({ pressed })),
          axes: nativePad.axes,
        },
      ]
    : (navigator.getGamepads?.() ?? []);
  let anyConnected = false;
  const now = performance.now();

  for (const pad of pads) {
    if (!pad || !pad.connected) continue;
    anyConnected = true;

    const prev = prevPressed.get(pad.index) ?? [];
    const pressed = pad.buttons.map((b) => b.pressed);
    // The bridge restarts with the current button levels. Treat the first
    // sample after gameplay as a baseline, not another press of Game Start.
    if (resuming || !document.hasFocus()) {
      prevPressed.set(pad.index, pressed);
      continue;
    }
    if (document.activeElement === document.body && !getActiveModal()) {
      const start =
        document.querySelector<HTMLButtonElement>(".main-start__link");
      if (start && !start.disabled && isVisible(start)) {
        start.focus({ preventScroll: true });
      }
    }
    const justPressed = (i: number) => pressed[i] && !prev[i];

    if (justPressed(BUTTON_A)) clickFocused();
    if (justPressed(BUTTON_B)) sendEscape();
    if (justPressed(BUTTON_LB)) moveFocusSequential(-1);
    if (justPressed(BUTTON_RB)) moveFocusSequential(1);

    // 방향 입력: D패드는 엣지 트리거 + 스틱은 반복 지연
    const stickX = pad.axes[0] ?? 0;
    const stickY = pad.axes[1] ?? 0;

    let dx = 0;
    let dy = 0;
    if (justPressed(BUTTON_DPAD_UP)) dy = -1;
    else if (justPressed(BUTTON_DPAD_DOWN)) dy = 1;
    else if (justPressed(BUTTON_DPAD_LEFT)) dx = -1;
    else if (justPressed(BUTTON_DPAD_RIGHT)) dx = 1;
    else if (now - lastMoveAt > MOVE_REPEAT_MS) {
      if (stickY < -STICK_THRESHOLD) dy = -1;
      else if (stickY > STICK_THRESHOLD) dy = 1;
      else if (stickX < -STICK_THRESHOLD) dx = -1;
      else if (stickX > STICK_THRESHOLD) dx = 1;
    }

    if (dx !== 0 || dy !== 0) {
      lastMoveAt = now;
      moveFocus(dx, dy);
      document.body.classList.add("gamepad-nav");
    }

    if (pressed.some((p, i) => p && !prev[i])) {
      document.body.classList.add("gamepad-nav");
    }

    prevPressed.set(pad.index, pressed);
  }

  if (anyConnected) resuming = false;
  // 마우스를 쓰기 시작하면 강조 표시를 끈다 (핸들러는 initGamepadNav에서 등록)
  rafId =
    anyConnected && !nativePad ? requestAnimationFrame(pollGamepads) : null;
};

export const initGamepadNav = (): void => {
  ensureFocusStyle();
  document.addEventListener("keydown", handleNavigationKey);
  const readNative = window.electronAPI?.getNativeGamepad;
  let timer: number | undefined;
  let reading = false;
  let visibilityGeneration = 0;
  let missingSince: number | undefined;
  const scheduleBrowser = () => {
    if (!document.hidden && !nativePad && rafId === null)
      rafId = requestAnimationFrame(pollGamepads);
  };
  // Even registering gamepad events can start Chromium's DirectInput worker.
  const enableBrowser = () => {
    if (!browserEnabled) {
      browserEnabled = true;
      window.addEventListener("gamepadconnected", scheduleBrowser);
      window.addEventListener("gamepaddisconnected", (e) =>
        prevPressed.delete(e.gamepad.index),
      );
    }
    scheduleBrowser();
  };
  const refresh = async () => {
    if (document.hidden || reading) return;
    if (!readNative) {
      enableBrowser();
      return;
    }
    reading = true;
    const requestedAt = visibilityGeneration;
    const state = await readNative().catch(() => null);
    reading = false;
    if (document.hidden) return;
    // An IPC reply queued before gameplay can arrive after the launcher
    // becomes visible again. Discard the stale buttons and resume once.
    if (requestedAt !== visibilityGeneration) {
      void refresh();
      return;
    }
    nativePad = state;
    if (state) {
      missingSince = undefined;
      if (rafId !== null) cancelAnimationFrame(rafId);
      pollGamepads();
    } else {
      // A missed bridge sample is not a release. Losing the previous buttons
      // here would turn a held A into another click on the next frame.
      missingSince ??= performance.now();
      if (
        performance.now() - missingSince >= 3000 &&
        !document.hidden &&
        document.hasFocus()
      ) {
        prevPressed.delete(-1);
        enableBrowser();
      }
    }
    timer = window.setTimeout(refresh, document.hasFocus() ? 25 : 250);
  };
  document.addEventListener("visibilitychange", () => {
    visibilityGeneration++;
    window.clearTimeout(timer);
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    nativePad = null;
    missingSince = undefined;
    prevPressed.clear();
    resuming = true;
    if (!document.hidden) void refresh();
  });
  window.addEventListener("mousedown", () =>
    document.body.classList.remove("gamepad-nav"),
  );
  void refresh();
};
