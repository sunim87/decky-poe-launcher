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

  function open() {
    const nav = new KakaoNavigation();
    const attempt = watchKakao("POE2");
    nav.assign(1, "GAME_START_POE2");
    nav.inherit(1, 2);
    return { nav, attempt };
  }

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
    const { nav } = open();
    const barrier = Promise.withResolvers<void>();
    const notify = vi.fn();
    nav.schedule(1, 1000, async (current) => {
      await barrier.promise;
      if (current()) notify("old");
    });
    await vi.advanceTimersByTimeAsync(1000);
    nav.schedule(2, 1000, async () => notify("new"));
    barrier.resolve();
    await vi.advanceTimersByTimeAsync(1000);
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
