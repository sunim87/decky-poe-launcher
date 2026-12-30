import { EventEmitter } from "node:events";
import { createContext, runInContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { watchPCRegistration } from "../kakao/pc-registration";

import type { BrowserWindow } from "electron";

const page = "https://security-center.kakaogames.com/pc/register";
const success = "지정 PC가 2026-12-29 22:36에 설정되었습니다.";

function fixture(href = page) {
  const location = { href };
  const body = { innerText: "PC 정보 수집" };
  const document = { body };
  let notify: (() => void) | undefined;
  let target: unknown;
  const world = createContext({
    document, location, Date,
    MutationObserver: class {
      constructor(private callback: () => void) {}
      observe(node: unknown) { notify = this.callback; target = node; }
      disconnect() { notify = undefined; }
    },
  });
  const run = vi.fn(async (_id: number, [{ code }]: { code: string }[]) => runInContext(code, world));
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, getURL: () => location.href,
    executeJavaScriptInIsolatedWorld: run,
  });
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, webContents: contents,
  }) as unknown as BrowserWindow;
  const confirmed = vi.fn();
  const arm = () => watchPCRegistration(win, confirmed);
  const mutate = (text: string) => { document.body.innerText = text; notify?.(); };
  const replaceBody = (innerText: string) => {
    document.body = { innerText };
    if (target === document) notify?.();
  };
  const clean = () => {
    expect(notify).toBeUndefined();
    expect(contents.eventNames()).toEqual([]);
    expect(win.listenerCount("closed")).toBe(0);
  };
  return { win, contents, location, body, arm, confirmed, mutate, replaceBody, clean, run };
}

const settled = () => new Promise<void>(resolve => setImmediate(resolve));

describe("manual Security Center PC registration", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T22:36:25+09:00"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["2026-12-29 22:34", "2026-12-29 22:38", "2026-12-29 55:99"])(
    "rejects a reloaded registration screen with timestamp %s", async stamp => {
      const f = fixture();
      const cancel = f.arm();
      f.location.href = page + "/complete";
      f.body.innerText = success.replace("2026-12-29 22:36", stamp);
      f.contents.emit("did-finish-load");
      await settled();
      cancel();
      expect(f.confirmed).not.toHaveBeenCalled();
      f.clean();
    });

  it("does not promote the preexisting receipt when load finishes during setup", async () => {
    const f = fixture();
    f.body.innerText = success;
    f.arm();
    f.contents.emit("did-finish-load");
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.clean();
  });

  it("does not promote a preexisting receipt after a same-document redirect during setup", async () => {
    const f = fixture();
    f.body.innerText = success;
    f.arm();
    f.location.href = page + "?phase=2#next";
    f.contents.emit("did-navigate-in-page", {}, f.location.href, true);
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.clean();
  });

  it("releases the isolated observer when pushState leaves the PC page", async () => {
    const f = fixture();
    f.arm();
    f.location.href = "https://security-center.kakaogames.com/";
    f.contents.emit("did-navigate-in-page", {}, f.location.href, true);
    await settled();
    f.clean();
    f.mutate(success);
    expect(f.confirmed).not.toHaveBeenCalled();
  });

  it("keeps a new result already in flight across a duplicate load notification", async () => {
    const f = fixture();
    f.arm();
    f.mutate(success.replace("22:36", "22:35"));
    f.contents.emit("did-finish-load");
    await settled();
    expect(f.confirmed).toHaveBeenCalledOnce();
    f.clean();
  });

  it("can cancel while the closing main frame is unavailable", () => {
    const f = fixture();
    const cancel = f.arm();
    f.contents.getURL = () => { throw new Error("frame disposed"); };
    expect(cancel).not.toThrow();
    expect(f.contents.eventNames()).toEqual([]);
    expect(f.win.listenerCount("closed")).toBe(0);
  });

  it("handles a failed confirmation callback without leaving listeners", async () => {
    const f = fixture();
    f.confirmed.mockRejectedValue(new Error("registration revoked"));
    f.arm();
    f.mutate(success);
    await settled();
    f.clean();
  });

  it("observes a replaced page body after an extended verification", async () => {
    const f = fixture();
    f.arm();
    vi.setSystemTime(new Date("2026-12-29T22:41:05+09:00"));
    f.replaceBody(success.replace("22:36", "22:40"));
    await settled();
    expect(f.confirmed).toHaveBeenCalledOnce();
    f.clean();
  });

  it("disposes listeners if isolated world execution throws synchronously", async () => {
    const f = fixture();
    f.run.mockImplementation(() => { throw new Error("frame disposed"); });
    f.arm();
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.clean();
  });

  it("accepts only the rendered dated completion sentence, once", async () => {
    const f = fixture();
    f.arm();
    f.mutate("지정 PC 설정이 완료되었습니다.");
    f.mutate("예시 " + success);
    f.mutate(success + " 오류");
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.mutate("지정 PC 설정이 완료되었습니다.\n" + success.replace("PC가 ", "PC가\n"));
    await settled();
    expect(f.confirmed).toHaveBeenCalledExactlyOnceWith();
    f.clean();
  });

  it.each(["did-finish-load", "did-navigate-in-page"])("handles %s on the main frame", async (event) => {
    const f = fixture();
    f.arm();
    f.body.innerText = success;
    f.contents.emit("did-navigate-in-page", {}, page, false);
    expect(f.run).toHaveBeenCalledTimes(1);
    f.location.href = page + "/complete";
    f.contents.emit(event, {}, f.location.href, true);
    await settled();
    expect(f.confirmed).toHaveBeenCalledOnce();
    f.clean();
  });

  it.each(["http://security-center.kakaogames.com/pc", page.replace("https://", "https://user@"),
    page.replace(".com", ".com.invalid"), page.replace("/pc/", "/pc-fake/")])("rejects %s", (url) => {
    const f = fixture(url);
    f.arm();
    expect(f.run).not.toHaveBeenCalled();
    f.clean();
  });

  it("invalidates old results even if the URL is reused", async () => {
    const f = fixture();
    f.arm();
    f.mutate(success);
    f.contents.emit("did-start-navigation", { isMainFrame: true, url: page });
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.contents.emit("did-start-navigation", { isMainFrame: true, url: "https://example.org/" });
    f.clean();
  });

  it("rejects preexisting success, cancellation, close and superseded results", async () => {
    const f = fixture();
    const stop = f.arm();
    f.mutate(success);
    stop();
    f.arm();
    await settled();
    f.clean();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.body.innerText = "";
    f.arm();
    f.mutate(success);
    f.arm();
    f.win.emit("closed");
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.clean();
  });

  it("detaches even when a page keeps changing without a registration result", async () => {
    const f = fixture();
    f.arm();
    for (let i = 0; i < 128; i++) f.mutate(String(i));
    f.mutate(success);
    await settled();
    expect(f.confirmed).not.toHaveBeenCalled();
    f.clean();
  });
});
