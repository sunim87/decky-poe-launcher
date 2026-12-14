import type { BrowserWindow } from "electron";
import type { AppContext } from "../events/types";

export function releaseHiddenLaunchWindows(
  windows: BrowserWindow[],
  context: Pick<AppContext, "mainWindow" | "debugWindow" | "isForcedVisible">,
  game: string,
  trigger: (id: number) => string | null,
) {
  let count = 0;
  for (const win of [...windows].reverse()) {
    if (
      win === context.mainWindow ||
      win === context.debugWindow ||
      win.isDestroyed() ||
      win.isVisible() ||
      context.isForcedVisible?.(win.id) ||
      win.webContents.isDestroyed()
    )
      continue;
    if (trigger(win.webContents.id) !== "GAME_START_" + game) continue;
    if (win.getChildWindows().some((child) => !child.isDestroyed())) continue;
    win.destroy();
    count++;
  }
  return count;
}
