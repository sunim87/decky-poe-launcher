import { KakaoHandoff } from "./kakao-handoff";
import { LaunchPreparation } from "./launch-preparation";
import { isWineEnvironment } from "../utils/wine";

import type { PCScope } from "./pc-auto-proceed";
import type { KakaoGameId } from "../../shared/kakao-url-policy";

// Both games share one automation window. Only the latest click owns it.
// Keep no BrowserWindow, protocol payload, or per-frame observer here.
let active: KakaoAttempt | undefined;

export class KakaoAttempt {
  readonly preparation: LaunchPreparation;
  private finish?: (started: boolean) => void;
  private waiting?: Promise<boolean>;
  private confirmed = false;
  private cancelled = false;
  private pcDialog?: AbortController;
  pcHomeKey?: string;
  pcCheck?: { scope: PCScope; remember: () => void };
  manualPC = false;
  private replacement?: ReturnType<typeof setTimeout>;
  resetting = false;
  pageTimerActive = false;
  pending = false;
  private consumed = false;
  spawned = false;

  private resetPCRequest() {
    this.pcDialog?.abort();
    this.pcHomeKey = undefined;
    this.pcCheck = undefined;
  }

  // A new login cancels pending handoffs, not the device's saved preference.
  loginRequired(forget: () => void) {
    if (!this.navigating()) return;
    this.resetPCRequest();
    forget();
  }

  requireManualPC() {
    if (!this.navigating() || this.manualPC) return;
    this.manualPC = true;
    this.resetPCRequest();
  }

  // Process detection and the spawn notification can arrive in either order.
  private finishPCCheck() {
    if (!this.pcCheck || !this.spawned || !this.confirmed || this.manualPC || !this.current()) return;
    this.pcCheck.remember();
    this.pcCheck = undefined;
  }

  // Native Electron message boxes are not BrowserWindows. Own only this
  // attempt's PC prompt and release it without scanning windows or titles.
  async withPCDialog<T>(show: (signal: AbortSignal) => Promise<T>) {
    if (!this.navigating() || this.pcDialog) return;
    const dialog = new AbortController();
    this.pcDialog = dialog;
    try {
      const result = await show(dialog.signal);
      if (!dialog.signal.aborted && this.navigating()) return result;
    } finally {
      this.pcDialog = undefined;
    }
  }

  // Some pages send an incomplete protocol first. Do not keep its contents
  // or let repeated malformed callbacks extend the deadline indefinitely.
  waitForReplacement(expired: () => void) {
    if (this.replacement || !this.navigating()) return;
    this.replacement = setTimeout(() => {
      this.replacement = undefined;
      if (this.navigating()) expired();
    }, 10000);
  }

  clearReplacement() {
    if (this.replacement) clearTimeout(this.replacement);
    this.replacement = undefined;
  }

  consume(spawned: boolean) {
    this.clearReplacement();
    if (spawned) this.preparation.done();
    this.consumed = true;
    this.spawned = spawned;
    this.finishPCCheck();
    this.finish?.(true);
  }

  constructor(readonly gameId: KakaoGameId) {
    this.preparation = new LaunchPreparation(
      "카카오 실행 창 생성",
      isWineEnvironment() ? new KakaoHandoff(gameId) : undefined,
    );
  }

  current() {
    return active === this && !this.cancelled;
  }

  navigating() {
    return this.current() && !this.confirmed && !this.pending && !this.consumed;
  }

  cancel() {
    this.clearReplacement();
    this.pcCheck = undefined;
    this.cancelled = true;
    this.pcDialog?.abort();
    this.finish?.(false);
  }

  confirm() {
    if (!this.current()) return;
    this.clearReplacement();
    this.preparation.kakao?.clientDetected();
    this.preparation.done();
    this.confirmed = true;
    this.finishPCCheck();
    this.pcDialog?.abort();
    this.finish?.(true);
  }

  // Only used after a failed load. Late process events and slow local
  // preparation must not turn into a second launch or a page error.
  handedOff(): Promise<boolean> {
    if (!this.current()) return Promise.resolve(false);
    if (!this.navigating()) return Promise.resolve(true);
    return this.waiting ??= new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.finish?.(false), 10000);
      this.finish = (started) => {
        clearTimeout(timer);
        this.finish = undefined;
        this.waiting = undefined;
        resolve(started);
      };
    });
  }
}

export function watchKakao(gameId: KakaoGameId) {
  active?.cancel();
  active = new KakaoAttempt(gameId);
  return active;
}

export function currentKakaoAttempt() {
  return active;
}

export function onKakaoClientStart(gameId: KakaoGameId) {
  if (active?.gameId === gameId) active.confirm();
}

export const watchPoe1 = () => watchKakao("POE1");
export const onPoe1Start = () => onKakaoClientStart("POE1");
