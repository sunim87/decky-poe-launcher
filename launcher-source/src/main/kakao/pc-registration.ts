import { KAKAO_SECURITY_CENTER_URL } from "../../shared/kakao-url-policy";

import type { BrowserWindow } from "electron";

const pcPage = /^https:\/\/security-center\.kakaogames\.com\/pc(?:[/?#]|$)/;
const world = 1001;
let cancelActive: (() => void) | undefined;

// The site may finish in place. Only a boolean leaves this isolated world.
const watch = String.raw`((afterNavigation, started) => new Promise(resolve => {
  globalThis.stopRegistration?.();
  if (!${pcPage}.test(location.href)) return resolve(false);
  const complete = () => {
    const receipt = /^\s*지정\s*PC\s*가\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s*에\s*설정되었습니다\.\s*$/m.exec(document.body?.innerText);
    if (!receipt) return false;
    // The site reports KST to the minute. Ignore past receipts and allow one minute of clock skew.
    const minute = Date.parse(receipt[1] + "T" + receipt[2] + ":00+09:00") / 60000;
    return minute >= started - 1 && minute <= Math.floor(Date.now() / 60000) + 1;
  };
  // A history change can arrive before the initial inspection resolves.
  if (!afterNavigation) globalThis.initialPCReceipt = complete();
  if (globalThis.initialPCReceipt) return resolve(false);
  if (afterNavigation && complete()) return resolve(true);
  let remaining = 128;
  const observer = new MutationObserver(() => {
    if (complete()) finish(true);
    else if (!--remaining) finish(false);
  });
  function finish(success) {
    observer.disconnect();
    delete globalThis.stopRegistration;
    resolve(success);
  }
  globalThis.stopRegistration = () => finish(false);
  observer.observe(document, { subtree: true, childList: true, characterData: true,
    attributeFilter: ["hidden", "class", "style"] });
}))`;

export function watchPCRegistration(win: BrowserWindow, confirmed: () => void): () => void {
  cancelActive?.();
  if (win.isDestroyed() || win.webContents.isDestroyed()) return () => {};
  const contents = win.webContents;
  const page = () => {
    try { return contents.isDestroyed() ? "" : contents.getURL(); }
    catch { return ""; }
  };
  const run = async (code: string) => {
    try { return await contents.executeJavaScriptInIsolatedWorld(world, [{ code }]); }
    catch { return false; }
  };
  const started = Math.floor(Date.now() / 60000);
  let revision = 0;
  let observed: string | undefined;
  function stop() {
    if (cancelActive !== stop) return;
    cancelActive = undefined;
    win.off("closed", stop);
    contents.off("destroyed", stop);
    contents.off("did-start-navigation", invalidate);
    contents.off("did-finish-load", loaded);
    contents.off("did-navigate-in-page", inPage);
    if (revision && page().startsWith(KAKAO_SECURITY_CENTER_URL))
      void run("globalThis.stopRegistration?.(); delete globalThis.initialPCReceipt");
  }
  function invalidate({ isMainFrame, url }: { isMainFrame: boolean; url: string }) {
    if (!isMainFrame) return;
    if (!pcPage.test(url)) return stop();
    revision++;
    observed = undefined;
  }
  function inPage(_event: unknown, _url: string, main: boolean) {
    if (main) loaded();
  }
  function loaded() { void inspect().catch(stop); }
  async function inspect() {
    const url = page();
    if (!pcPage.test(url)) return stop();
    // A duplicate load event must neither promote an old receipt nor discard a new one.
    if (url === observed) return;
    observed = url;
    const current = ++revision;
    const success = await run(`${watch}(${current > 1},${started})`);
    if (current !== revision || cancelActive !== stop) return;
    stop();
    if (success === true && !win.isDestroyed() && page() === url)
      await confirmed();
  }
  cancelActive = stop;
  win.once("closed", stop);
  contents.once("destroyed", stop);
  contents.on("did-start-navigation", invalidate);
  contents.on("did-finish-load", loaded);
  contents.on("did-navigate-in-page", inPage);
  loaded();
  return stop;
}
