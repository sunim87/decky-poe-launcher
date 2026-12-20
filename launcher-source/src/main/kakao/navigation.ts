import { currentKakaoAttempt, type KakaoAttempt } from "../game/poe1-navigation";
import {
  getGameStatus,
  isAutomationWindowDependentStatus,
} from "../state/GameStatusStore";

type Flow = {
  trigger: string;
  attempt?: KakaoAttempt;
  activeId?: number;
  interactiveIds: Set<number>;
};

// A click owns the top-level page and its popups, even when two successive
// clicks have exactly the same trigger. Never infer a click from a URL.
export class KakaoNavigation {
  private readonly windows = new Map<number, Flow>();
  private active?: Flow;
  private timer?: { ticket: ReturnType<typeof setTimeout>; popupGrace: boolean };

  stopTimer() {
    if (this.timer) clearTimeout(this.timer.ticket);
    this.timer = undefined;
    if (this.active?.attempt) this.active.attempt.pageTimerActive = false;
  }

  // A previously unknown login page may only ask to be shown, without
  // naming a handler or sending a timeout update.
  interactive(id: number) {
    const flow = this.windows.get(id);
    if (!flow || !this.page(id)) return;
    // The previous page can live in this same window (login redirect).
    this.stopTimer();
    flow.activeId = id;
    flow.interactiveIds.add(id);
  }

  // A login click may open another window instead of navigating. The
  // opener's delayed fallback must not take focus from that popup or
  // interrupt the grace period after the user closed it.
  canRevealStalledLogin(id: number, visible: (id: number) => boolean) {
    const manual = this.accountPage(id, "ACCOUNT_MANUAL_LOGIN");
    if (this.timer || (!this.page(id) && !manual)) return false;
    if (manual && this.active?.activeId !== id) return false;
    let latest: number | undefined;
    for (const [other, flow] of this.windows) {
      if (flow !== this.active) continue;
      if (other !== id && visible(other)) return false;
      latest = other;
    }
    return latest === id;
  }

  // Unknown verification pages request visibility without installing a
  // timeout. A hidden opener may also update its timer after the popup.
  automationWindow<T>(resolve: (id: number) => T | undefined, interactive: (win: T) => boolean) {
    const flow = this.active;
    if (!flow?.attempt?.current() || flow.attempt.resetting) return;
    let fallback: T | undefined;
    let visible: T | undefined;
    for (const [id, owner] of this.windows) {
      if (owner !== flow) continue;
      const win = resolve(id);
      if (win === undefined) continue;
      if (interactive(win)) {
        if (id === flow.activeId) return win;
        visible = win;
      }
      if (fallback === undefined || id === flow.activeId) fallback = win;
    }
    return visible ?? fallback;
  }

  // The timeout may already be resizing or collecting diagnostics when
  // another page takes over. Check its ticket again after each await.
  schedule(id: number, ms: number, notify: (current: () => boolean) => Promise<void>, popupGrace = false) {
    const flow = this.windows.get(id);
    const attempt = this.page(id);
    if (!flow || !attempt) return;
    flow.activeId = id;
    this.stopTimer();
    if (ms === -1) return;
    const current = () => this.timer?.ticket === ticket && this.page(id) === attempt;
    const ticket = setTimeout(async () => {
      try {
        if (current()) await notify(current);
      } finally {
        if (this.timer?.ticket === ticket) {
          this.timer = undefined;
          attempt.pageTimerActive = false;
        }
      }
    }, ms);
    this.timer = { ticket, popupGrace };
    attempt.pageTimerActive = true;
  }

  assign(id: number, trigger: string) {
    this.stopTimer();
    const attempt = currentKakaoAttempt();
    const isLaunch = trigger.startsWith("GAME_START_");
    const flow: Flow = { trigger, interactiveIds: new Set() };
    if (trigger === "ACCOUNT_MANUAL_LOGIN") flow.activeId = id;
    if (isLaunch && attempt && trigger === "GAME_START_" + attempt.gameId)
      flow.attempt = attempt;
    this.active = flow;
    this.windows.set(id, flow);
  }

  inherit(parent: number, child: number) {
    const flow = this.windows.get(parent);
    if (!flow) return;
    // Closing an input popup does not grant the old manual opener a new
    // reveal. An explicit retry assigns the window a fresh flow.
    if (flow.trigger === "ACCOUNT_MANUAL_LOGIN") flow.activeId = child;
    this.windows.set(child, flow);
  }

  // Keep the original purpose for cleanup, including after handoff.
  trigger(id: number) {
    return this.windows.get(id)?.trigger ?? null;
  }

  accountPage(id: number, trigger: "ACCOUNT_VALIDATION" | "ACCOUNT_MANUAL_LOGIN") {
    return this.active?.trigger === trigger && this.windows.get(id) === this.active;
  }

  // Popups can outlive their direct opener. Resolve from live webContents
  // instead of retaining a chain of BrowserWindow references across logins.
  remainingWindow<T>(resolve: (id: number) => T | undefined) {
    let latest: T | undefined;
    for (const [id, flow] of this.windows) {
      if (flow !== this.active) continue;
      latest = resolve(id) ?? latest;
    }
    return latest;
  }

  // Pending or consumed pages may still emit duplicate protocols. The launch
  // handler counts and ignores them. Their other web events must stop here.
  owner(id: number) {
    const flow = this.windows.get(id);
    if (!flow || flow !== this.active) return;
    const attempt = flow.attempt;
    if (attempt?.current() && !attempt.resetting) return attempt;
  }

  page(id: number) {
    const attempt = this.owner(id);
    if (attempt?.navigating()) return attempt;
  }

  close(id: number, abandoned?: (attempt: KakaoAttempt) => void) {
    const flow = this.windows.get(id);
    if (!flow) return;
    this.windows.delete(id);
    if (this.active !== flow) return;
    // A nested prompt can close while its login is still visible. Remember
    // that login until it too closes, even if the opener took activeId back.
    const closedInteractive = flow.interactiveIds.delete(id);
    for (const [remainingId, other] of this.windows) {
      if (other !== flow) continue;
      const attempt = flow.attempt;
      if (abandoned && attempt?.navigating() &&
          (flow.activeId === id || (closedInteractive && (!this.timer || this.timer.popupGrace)))) {
        // A login popup often closes before the opener receives its redirect.
        // Give it one navigation grace period. New page timers supersede this.
        this.schedule(remainingId, 10000, async () => abandoned(attempt), true);
      }
      return;
    }
    this.stopTimer();
    this.active = undefined;
    // A popup closing during login, or a helper closing the browser during
    // local preparation, does not indicate that game launch failed.
    if (flow.attempt?.navigating()) return flow.attempt;
  }
}

// Cover the page-load interval before the direct handler sets pending, and
// the short gap between creation of start.exe and detection of the client.
export function kakaoStartBusy() {
  const attempt = currentKakaoAttempt();
  if (!attempt?.current()) return false;
  if (attempt.pending) return true;
  const { status } = getGameStatus(attempt.gameId, "Kakao Games");
  return isAutomationWindowDependentStatus(status) || status === "ready";
}

export function currentDocument(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  return !event.sender.isDestroyed() && !!event.senderFrame &&
    event.senderFrame === event.sender.mainFrame;
}
