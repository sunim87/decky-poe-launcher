import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentKakaoAttempt, watchKakao } from "../game/poe1-navigation";
import { KakaoNavigation, kakaoStartBusy } from "../kakao/navigation";
import { resetGameStatusCacheForTests, updateGameStatusCache } from "../state/GameStatusStore";

vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));

describe("Kakao window ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetGameStatusCacheForTests();
  });
  afterEach(() => {
    currentKakaoAttempt()?.cancel();
    vi.useRealTimers();
  });

  it("drops closed authentication popups and their timers across 50 launches", () => {
    const nav = new KakaoNavigation();
    for (let id = 1; id < 101; id += 2) {
      const attempt = watchKakao("POE2");
      nav.assign(id, "GAME_START_POE2");
      nav.inherit(id, id + 1);
      nav.schedule(id, 30000, vi.fn());
      nav.interactive(id + 1);
      nav.close(id + 1);
      nav.close(id);
      attempt.cancel();
      expect(nav.owner(id)).toBeFalsy();
      expect(nav.owner(id + 1)).toBeFalsy();
      expect(nav.remainingWindow(value => value)).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  function open() {
    const nav = new KakaoNavigation();
    const attempt = watchKakao("POE2");
    nav.assign(1, "GAME_START_POE2");
    nav.inherit(1, 2);
    return { nav, attempt };
  }

  it("recovers the active opener when nested account popups close out of order", () => {
    const nav = new KakaoNavigation();
    nav.assign(1, "ACCOUNT_MANUAL_LOGIN");
    nav.inherit(1, 2);
    nav.inherit(2, 3);
    nav.close(2);
    expect(nav.remainingWindow((id) => id === 3 ? undefined : id)).toBe(1);
    nav.close(3);
    expect(nav.remainingWindow((id) => id)).toBe(1);
    nav.assign(4, "ACCOUNT_VALIDATION");
    expect(nav.remainingWindow((id) => id === 4 ? undefined : id)).toBeUndefined();
    nav.close(4);
    expect(nav.remainingWindow((id) => id)).toBeUndefined();
  });

  it("rejects stale validation and manual login windows after the game takes over", () => {
    const nav = new KakaoNavigation();
    nav.assign(1, "ACCOUNT_VALIDATION");
    nav.inherit(1, 2);
    expect(nav.accountPage(2, "ACCOUNT_VALIDATION")).toBe(true);
    nav.assign(1, "ACCOUNT_MANUAL_LOGIN");
    nav.inherit(1, 3);
    expect(nav.accountPage(2, "ACCOUNT_VALIDATION")).toBe(false);
    const attempt = watchKakao("POE2");
    nav.assign(1, "GAME_START_POE2");
    expect(nav.accountPage(1, "ACCOUNT_VALIDATION")).toBe(false);
    expect(nav.accountPage(3, "ACCOUNT_MANUAL_LOGIN")).toBe(false);
    expect(nav.owner(3)).toBeUndefined();
    expect(nav.close(2)).toBeUndefined();
    expect(nav.page(1)).toBe(attempt);
  });

  it("drops the previous page timeout when the same window requests user input", async () => {
    const { nav } = open();
    const warn = vi.fn();
    nav.schedule(1, 10000, warn);
    nav.interactive(1);
    await vi.advanceTimersByTimeAsync(10001);
    expect(warn).not.toHaveBeenCalled();
  });

  it("releases timer callbacks when the request changes or the last window closes", () => {
    const { nav } = open();
    nav.schedule(1, 30000, vi.fn());
    nav.assign(1, "GAME_START_POE2");
    expect(vi.getTimerCount()).toBe(0);
    nav.schedule(1, 30000, vi.fn());
    nav.close(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("follows a visible interactive popup even when only the opener sends a timeout", async () => {
    const { nav, attempt } = open();
    const warn = vi.fn();
    const pick = () => nav.automationWindow((id) => id, (id) => id === 2);
    nav.schedule(1, 10000, warn);
    nav.interactive(2);
    await vi.advanceTimersByTimeAsync(10001);
    expect(warn).not.toHaveBeenCalled();
    expect(pick()).toBe(2);
    // The hidden opener may finish loading after the popup.
    nav.schedule(1, -1, warn);
    expect(pick()).toBe(2);
    attempt.pending = true;
    expect(pick()).toBe(2);
    nav.close(2);
    expect(pick()).toBe(1);
    attempt.cancel();
    expect(pick()).toBeUndefined();
  });

  it("excludes stale popups and account validation from active launch windows", () => {
    const { nav } = open();
    const pick = () => nav.automationWindow((id) => id, (id) => id === 2);
    nav.interactive(2);
    watchKakao("POE2");
    expect(pick()).toBeUndefined();
    nav.assign(3, "GAME_START_POE2");
    expect(pick()).toBe(3);
    nav.assign(3, "ACCOUNT_VALIDATION");
    expect(pick()).toBeUndefined();
  });

  it("ignores even duplicate protocols once a new account window takes over", () => {
    const { nav, attempt } = open();
    attempt.consume(true);
    nav.assign(1, "ACCOUNT_MANUAL_LOGIN");
    expect(nav.owner(2)).toBeUndefined();
    expect(nav.accountPage(1, "ACCOUNT_MANUAL_LOGIN")).toBe(true);
    expect(nav.close(1)).toBeUndefined();
    expect(nav.owner(2)).toBeUndefined();
    expect(nav.close(2)).toBeUndefined();
  });

  it.each(["POE1", "POE2"] as const)("isolates old POE2 popups on %s launch", (game) => {
    const { nav } = open();
    const second = watchKakao(game);
    nav.assign(1, "GAME_START_" + game);
    nav.inherit(2, 3);
    nav.inherit(1, 4);
    expect(nav.owner(2)).toBeUndefined();
    expect(nav.owner(3)).toBeUndefined();
    expect(nav.close(2)).toBeUndefined();
    expect(nav.close(3)).toBeUndefined();
    expect(nav.page(4)).toBe(second);
    expect(nav.close(4)).toBeUndefined();
    expect(nav.close(1)).toBe(second);
    expect(nav.close(1)).toBeUndefined();
  });

  it("blocks callbacks during blank reset and page events after handoff", () => {
    const { nav, attempt } = open();
    attempt.resetting = true;
    expect(nav.owner(1)).toBeUndefined();
    attempt.resetting = false;
    expect(nav.page(1)).toBe(attempt);
    attempt.pending = true;
    expect(nav.owner(2)).toBe(attempt);
    expect(nav.page(2)).toBeUndefined();
    expect(nav.close(2)).toBeUndefined();
    attempt.consume(true);
    attempt.pending = false;
    expect(nav.page(1)).toBeUndefined();
    expect(nav.trigger(1)).toBe("GAME_START_POE2");
    expect(nav.close(1)).toBeUndefined();
  });

  it.each(["matched", "unrecognised", "late opener"])("allows retry after closing a %s login popup with a silent hidden opener", async (kind) => {
    const { nav, attempt } = open();
    const reset = vi.fn();
    if (kind === "matched") nav.schedule(2, -1, vi.fn());
    else nav.interactive(2);
    if (kind === "late opener") nav.schedule(1, -1, vi.fn());
    expect(vi.getTimerCount()).toBe(0);
    nav.close(2, reset);
    await vi.advanceTimersByTimeAsync(9999);
    expect(reset).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reset).toHaveBeenCalledWith(attempt);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the opener's new page timeout when the old interactive popup closes", async () => {
    const { nav } = open();
    const warn = vi.fn();
    const reset = vi.fn();
    nav.interactive(2);
    nav.schedule(1, 11000, warn);
    nav.close(2, reset);
    await vi.advanceTimersByTimeAsync(11000);
    expect(warn).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
  });

  it.each([9500, 15000])("gives the outer login its full redirect grace when it closes after %ims", async (delay) => {
    const { nav, attempt } = open();
    const reset = vi.fn();
    let visible = true;
    const abandon = () => {
      if (!visible) reset(attempt);
    };
    nav.interactive(2);
    nav.inherit(2, 3);
    nav.interactive(3);
    // The main process ignores abandonment while an input window is visible.
    nav.close(3, abandon);
    await vi.advanceTimersByTimeAsync(delay);
    expect(attempt.navigating()).toBe(true);
    visible = false;
    nav.close(2, abandon);
    await vi.advanceTimersByTimeAsync(9999);
    expect(reset).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reset).toHaveBeenCalledExactlyOnceWith(attempt);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN"])(
    "only lets the current stalled %s page reveal itself with no other input window", (trigger) => {
      const { nav, attempt } = open();
      if (trigger === "ACCOUNT_MANUAL_LOGIN") {
        nav.assign(1, trigger);
        nav.inherit(1, 2);
      }
      const hidden = () => false;
      expect(nav.canRevealStalledLogin(1, hidden)).toBe(false);
      expect(nav.canRevealStalledLogin(2, (id) => id === 1)).toBe(false);
      expect(nav.canRevealStalledLogin(2, hidden)).toBe(true);
      if (trigger === "GAME_START_POE2") {
        attempt.pending = true;
        expect(nav.canRevealStalledLogin(2, hidden)).toBe(false);
        attempt.pending = false;
      }
      nav.assign(1, "ACCOUNT_VALIDATION");
      expect(nav.canRevealStalledLogin(2, hidden)).toBe(false);
      expect(nav.canRevealStalledLogin(1, hidden)).toBe(false);
    },
  );

  it("does not reopen a stalled hidden opener while cancelling a login", async () => {
    const { nav, attempt } = open();
    const reset = vi.fn(() => attempt.cancel());
    nav.interactive(2);
    nav.close(2, reset);
    expect(nav.canRevealStalledLogin(1, () => false)).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(reset).toHaveBeenCalledOnce();
    expect(nav.canRevealStalledLogin(1, () => false)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("suppresses the old manual opener after closing a popup, but allows an explicit retry", () => {
    const nav = new KakaoNavigation();
    nav.assign(1, "ACCOUNT_MANUAL_LOGIN");
    nav.inherit(1, 2);
    nav.close(2);
    expect(nav.canRevealStalledLogin(1, () => false)).toBe(false);
    nav.assign(1, "ACCOUNT_MANUAL_LOGIN");
    expect(nav.canRevealStalledLogin(1, () => false)).toBe(true);
  });

  it.each(["page", "pending", "spawned", "confirmed", "cancelled"])(
    "never resets a continuing or completed login after a popup closes (%s)", async (next) => {
      const { nav, attempt } = open();
      const reset = vi.fn();
      nav.schedule(2, -1, vi.fn());
      nav.close(2, reset);
      if (next === "page") nav.schedule(1, -1, vi.fn());
      if (next === "pending") attempt.pending = true;
      if (next === "spawned") attempt.consume(true);
      if (next === "confirmed") attempt.confirm();
      if (next === "cancelled") attempt.cancel();
      await vi.advanceTimersByTimeAsync(15000);
      expect(reset).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("invalidates a timeout already resizing a window without clearing the replacement", async () => {
    const { nav, attempt } = open();
    const barrier = Promise.withResolvers<void>();
    const notify = vi.fn();
    nav.schedule(1, 1000, async (current) => {
      await barrier.promise;
      if (current()) notify("old");
    });
    await vi.advanceTimersByTimeAsync(1000);
    nav.schedule(2, 1000, async () => notify("new"));
    barrier.resolve();
    await vi.advanceTimersByTimeAsync(999);
    expect(attempt.pageTimerActive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt.pageTimerActive).toBe(false);
    expect(notify.mock.calls).toEqual([["new"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prevents a stale popup from pausing a new click's timer", async () => {
    const { nav } = open();
    watchKakao("POE2");
    nav.assign(1, "GAME_START_POE2");
    const warn = vi.fn();
    nav.schedule(1, 1000, warn);
    nav.schedule(2, -1, vi.fn());
    await vi.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("only holds configuration during web and local preparation", () => {
    const { attempt } = open();
    for (const status of ["preparing", "processing", "authenticating", "ready", "running", "idle", "error"] as const) {
      updateGameStatusCache({ gameId: "POE2", serviceId: "Kakao Games", status });
      expect(kakaoStartBusy()).toBe(!["running", "idle", "error"].includes(status));
    }
    attempt.pending = true;
    expect(kakaoStartBusy()).toBe(true);
    attempt.cancel();
    expect(kakaoStartBusy()).toBe(false);
  });
});
