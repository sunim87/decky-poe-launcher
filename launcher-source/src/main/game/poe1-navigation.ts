import { KakaoHandoff } from "./kakao-handoff";
import { LaunchPreparation } from "./launch-preparation";
import { isWineEnvironment } from "../utils/wine";

import type { KakaoGameId } from "../../shared/kakao-url-policy";

// Both games share one automation window. Only the latest click owns it.
// Keep no BrowserWindow, protocol payload, or per-frame observer here.
let active: KakaoAttempt | undefined;

export class KakaoAttempt {
  readonly preparation: LaunchPreparation;
  private finish?: (started: boolean) => void;
  private confirmed = false;
  private cancelled = false;
  private replacement?: ReturnType<typeof setTimeout>;
  resetting = false;
  pageTimerActive = false;
  pending = false;
  private consumed = false;
  spawned = false;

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
    this.cancelled = true;
    this.finish?.(false);
  }

  confirm() {
    if (!this.current()) return;
    this.clearReplacement();
    this.preparation.kakao?.clientDetected();
    this.preparation.done();
    this.confirmed = true;
    this.finish?.(true);
  }

  // Only used after a failed load. Late process events and slow local
  // preparation must not turn into a second launch or a page error.
  handedOff(): Promise<boolean> {
    if (!this.current()) return Promise.resolve(false);
    if (!this.navigating()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish?.(false), 10000);
      this.finish = (started) => {
        clearTimeout(timer);
        this.finish = undefined;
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
