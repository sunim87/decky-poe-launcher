import path from "node:path";
import { pathToFileURL } from "node:url";

import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";

export function isLauncherDocument(url: string) {
  const entry = url.split(/[?#]/, 1)[0];
  const { DIST, VITE_DEV_SERVER_URL } = process.env;
  if (DIST && entry === pathToFileURL(path.join(DIST, "index.html")).href) return true;
  // loadLauncherPage can fall back to the bundled index when Vite fails.
  return !!VITE_DEV_SERVER_URL && URL.canParse(VITE_DEV_SERVER_URL) &&
    entry === new URL(VITE_DEV_SERVER_URL).href.split(/[?#]/, 1)[0];
}

// A live main frame may have navigated away from the launcher since creation.
export function launcherOwner(event: IpcMainEvent | IpcMainInvokeEvent, win?: BrowserWindow | null) {
  const { sender, senderFrame } = event;
  if (!win || win.isDestroyed() || sender !== win.webContents || sender.isDestroyed() ||
      !senderFrame || senderFrame !== sender.mainFrame || !senderFrame.url) return;
  if (isLauncherDocument(senderFrame.url)) return sender.id;
}

type Listener<E, R> = Parameters<(
  channel: string,
  // Electron types the remaining arguments as any as well.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (event: E, ...args: any[]) => R,
) => void>;

export interface LauncherIpc {
  handle(...args: Listener<IpcMainInvokeEvent, unknown>): void;
  on(...args: Listener<IpcMainEvent, void>): void;
}

/** Register handlers that only answer the launcher's own document. Login
 * pages have a separate preload and separate channels. */
export function launcherIpc(windows: () => (BrowserWindow | null | undefined)[]): LauncherIpc {
  const allowed = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    windows().some((win) => launcherOwner(event, win) !== undefined);
  return {
    handle(channel, listener) {
      ipcMain.handle(channel, (event, ...args) => {
        if (!allowed(event)) throw new Error("런처 화면에서만 사용할 수 있는 요청입니다.");
        return listener(event, ...args);
      });
    },
    on(channel, listener) {
      ipcMain.on(channel, (event, ...args) => {
        if (allowed(event)) listener(event, ...args);
      });
    },
  };
}

/** Keep a launcher window on its own document and send links to the browser. */
export function lockLauncherWindow(win: BrowserWindow, openExternal: (url: string) => void) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isLauncherDocument(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (!isLauncherDocument(url)) event.preventDefault();
  });
}
