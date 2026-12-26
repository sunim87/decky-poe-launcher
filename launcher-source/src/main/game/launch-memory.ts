import { logger } from "../utils/logger";
import { isWineEnvironment } from "../utils/wine";

import type { AppContext } from "../events/types";
import type { BrowserWindow } from "electron";

// Wine gaming mode has no taskbar tray to reopen a hidden launcher.
export const startInTray = () => process.argv.includes("--hidden") && !isWineEnvironment();

// The returning renderer subscribes to the existing update session using
// this flag. A failed first load must not turn the retry into a fresh boot.
export async function loadLauncherPage(
  win: Pick<BrowserWindow, "loadFile" | "loadURL">,
  index: string,
  restored: boolean,
  devUrl: string | undefined,
  canRetry: () => boolean,
) {
  const loadLocal = () => win.loadFile(index, restored ? { query: { resume: "1" } } : undefined);
  try {
    if (devUrl) await win.loadURL(devUrl);
    else await loadLocal();
  } catch (error) {
    if (!canRetry()) return;
    logger.error("[Main] Failed to load launcher UI", error);
    await loadLocal();
  }
}

// Own only the window hidden by the game. The Electron app, login session and
// existing process watcher stay alive until the last game's stop grace expires.
export class GameUi {
  private hidden = false;
  private playing = false;
  private released = false;
  // The first process scan runs before the first ready-to-show as well.
  private restoring = !startInTray();
  private releaseWhenReady = false;
  private blockedRelease = false;
  private retry?: ReturnType<typeof setImmediate>;
  private cancelLoadRelease?: () => void;
  private patchReady = false;
  private patchWaiter?: () => void;
  private patchPromise?: Promise<void>;

  constructor(private readonly host: {
    current: () => BrowserWindow | null;
    quitting: () => boolean;
    canRelease: () => boolean;
    recreate: () => void;
  }) {}

  get sleeping() {
    return this.released && !this.host.quitting();
  }

  onRunningChange(running: boolean) {
    this.cancelDeferredRelease();
    this.playing = running;
    if (this.host.quitting()) return;
    const win = this.host.current();
    if (running) {
      this.hidden = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
      if (this.hidden) win?.hide();
    } else if (this.sleeping) {
      this.restore();
    } else if (this.hidden) {
      this.hidden = false;
      if (win && !win.isDestroyed() && !win.isVisible()) win.show();
    }
  }

  // The ten-second release can coincide with a confirmation or report.
  // Retry only on a completion event, after Electron has removed the window.
  onBlockerCleared() {
    if (!this.blockedRelease || this.retry) return;
    this.retry = setImmediate(() => {
      this.retry = undefined;
      this.blockedRelease = false;
      this.resumeRelease();
    });
  }

  private cancelDeferredRelease() {
    this.blockedRelease = false;
    if (this.retry) clearImmediate(this.retry);
    this.retry = undefined;
    this.releaseWhenReady = false;
    this.cancelLoadRelease?.();
    this.cancelLoadRelease = undefined;
  }

  private resumeRelease() {
    // Electron callbacks run after the process handler's try/catch returns.
    try {
      this.release();
    } catch {
      logger.warn("[Memory] Deferred window cleanup skipped.");
    }
  }

  release() {
    const win = this.host.current();
    if (!this.playing || this.released || this.host.quitting() ||
        !win || win.isDestroyed() || win.isVisible() || win.isMinimized() ||
        win.webContents.isDestroyed() || win.webContents.isDevToolsOpened()) return;
    if (!this.hidden) {
      this.releaseWhenReady = this.restoring;
      return;
    }
    if (win.webContents.isLoading()) {
      // A rapid restart can beat the returning renderer. Wait only for this
      // load event, never poll and never retain the window across games.
      if (!this.cancelLoadRelease) {
        const contents = win.webContents;
        const retry = () => {
          if (this.cancelLoadRelease !== cancel) return;
          this.cancelLoadRelease = undefined;
          if (this.host.current() === win) this.resumeRelease();
        };
        const cancel = () => contents.removeListener("did-stop-loading", retry);
        this.cancelLoadRelease = cancel;
        contents.once("did-stop-loading", retry);
      }
      return;
    }
    if (!this.host.canRelease()) {
      this.blockedRelease = true;
      return;
    }

    // destroy() can synchronously emit closed and window-all-closed.
    this.cancelDeferredRelease();
    this.released = true;
    try {
      win.destroy();
    } catch (error) {
      if (!win.isDestroyed()) this.released = false;
      throw error;
    }
  }

  restore() {
    if (!this.sleeping) return;
    this.hidden = false;
    this.released = false;
    // A tray/patch request while playing is an explicit request to show the UI.
    this.restoring = !this.playing;
    try {
      this.host.recreate();
    } catch (error) {
      // Keep the tray and second-instance recovery path available.
      const win = this.host.current();
      this.released = !win || win.isDestroyed();
      throw error;
    }
  }

  allowShow() {
    // A game can restart while the new renderer is loading.
    if (this.restoring && this.playing) this.hidden = true;
    this.restoring = false;
    if (this.releaseWhenReady) {
      this.releaseWhenReady = false;
      this.resumeRelease();
    }
    return !this.hidden && !this.host.quitting();
  }

  onClosed() {
    this.cancelDeferredRelease();
    this.patchReady = false;
    this.patchWaiter?.();
  }

  onPatchReady() {
    this.patchReady = true;
    this.patchWaiter?.();
  }

  // A patch failure can arrive before the normal three-second stop grace.
  // Wait for React to subscribe before emitting the one-shot repair prompt.
  async ensurePatchWindow() {
    this.restore();
    if (this.patchReady || !this.host.current() || this.host.quitting()) return;
    return this.patchPromise ??= new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.patchWaiter = undefined;
        this.patchPromise = undefined;
        resolve();
      };
      const timer = setTimeout(done, 10000);
      this.patchWaiter = done;
    });
  }
}

export function releaseHiddenLaunchWindows(
  windows: BrowserWindow[],
  context: Pick<AppContext, "mainWindow" | "debugWindow" | "isForcedVisible">,
  game: string,
  trigger: (id: number) => string | null,
) {
  let count = 0;
  // Electron does not promise child-last ordering. A skipped parent would
  // keep the main renderer resident for the rest of the game.
  const remaining = new Set(windows);
  const disposable = (win: BrowserWindow) =>
    win !== context.mainWindow && win !== context.debugWindow &&
    !win.isDestroyed() && !win.isVisible() && !context.isForcedVisible?.(win.id) &&
    !win.webContents.isDestroyed() && trigger(win.webContents.id) === "GAME_START_" + game;
  const dispose = (win: BrowserWindow) => {
    if (!remaining.delete(win) || !disposable(win)) return;
    const children = win.getChildWindows();
    if (children.length) {
      children.forEach(dispose);
      // A child's close handler may show, repurpose or destroy its parent.
      if (!disposable(win) || win.getChildWindows().some((child) => !child.isDestroyed())) return;
    }
    win.destroy();
    count++;
  };
  for (const win of windows) {
    try {
      dispose(win);
    } catch {
      // Electron may invalidate a window while its siblings are closing.
      logger.warn("[Memory] Skipped unavailable launch window.");
    }
  }
  return count;
}
