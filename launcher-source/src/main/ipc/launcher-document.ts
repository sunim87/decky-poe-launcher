import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";

// A live main frame may have navigated away from the launcher since creation.
export function launcherOwner(event: IpcMainEvent | IpcMainInvokeEvent, win?: BrowserWindow | null) {
  const { sender, senderFrame } = event;
  if (!win || win.isDestroyed() || sender !== win.webContents || sender.isDestroyed() ||
      !senderFrame || senderFrame !== sender.mainFrame || !senderFrame.url) return;
  const entry = senderFrame.url.split(/[?#]/, 1)[0];
  const { DIST, VITE_DEV_SERVER_URL } = process.env;
  if (DIST && entry === pathToFileURL(path.join(DIST, "index.html")).href) return sender.id;
  // loadLauncherPage can fall back to the bundled index when Vite fails.
  if (VITE_DEV_SERVER_URL && URL.canParse(VITE_DEV_SERVER_URL) &&
      entry === new URL(VITE_DEV_SERVER_URL).href.split(/[?#]/, 1)[0])
    return sender.id;
}
