import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
} from "electron";

import { KAKAO_PARTITION } from "./session";
import {
  KAKAO_SECURITY_CENTER_URL,
  isKakaoGamesAgreementUrl,
  isKakaoMemberUrl,
  isKakaoSecurityCenterUrl,
} from "../../shared/kakao-url-policy";
import { isKakaoStarterUrl } from "../game/KakaoDirectLaunch";
import { safeLaunchError } from "../game/launch-preparation";
import { launcherOwner } from "../ipc/launcher-document";
import { logger } from "../utils/logger";

export const SECURITY_CENTER_WINDOW_ARG = "--poe-security-center-window";

export interface KakaoSecurityCenterWindowManagerOptions {
  icon?: string;
  createWindow?: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  onWindowClosed?: () => void;
  onStarterProtocol?: (win: BrowserWindow, url: string) => void;
}

const identityHosts = new Set([
  "identification.kakaogames.com",
  "accounts.kakao.com",
  "kauth.kakao.com",
  "logins.daum.net",
  "safe.ok-name.co.kr",
  "card.ok-name.co.kr",
]);

export function isAllowedSecurityCenterPopupUrl(rawUrl: string): boolean {
  // Verification can open a blank window before submitting a form into it.
  if (rawUrl === "" || rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      (isKakaoSecurityCenterUrl(parsed) ||
        isKakaoMemberUrl(parsed) ||
        isKakaoGamesAgreementUrl(parsed) ||
        identityHosts.has(parsed.hostname))
    );
  } catch {
    return false;
  }
}

function isAbortedNavigationError(error: unknown): boolean {
  const err = error as { code?: unknown; errno?: unknown } | undefined;
  return err?.code === "ERR_ABORTED" || err?.code === -3 || err?.errno === -3;
}

export class KakaoSecurityCenterWindowManager {
  private rootWindow: BrowserWindow | null = null;
  private readonly windows = new Set<BrowserWindow>();
  private creating?: { win?: BrowserWindow };

  constructor(
    private readonly options: KakaoSecurityCenterWindowManagerOptions = {},
  ) {}

  private createWindow(
    options: BrowserWindowConstructorOptions,
    opener?: BrowserWindow,
  ): BrowserWindow {
    // Electron emits browser-window-created synchronously, before construction
    // returns. Claim only one window and revoke it if construction fails.
    const pending: { win?: BrowserWindow } = {};
    this.creating = pending;
    try {
      const win = this.options.createWindow
        ? this.options.createWindow(options)
        : new BrowserWindow(options);
      pending.win = win;
      if (this.creating !== pending || win.isDestroyed() || (opener && !this.owns(opener))) {
        throw new Error("Security center opener closed");
      }
      this.registerWindow(win);
      return win;
    } catch (error) {
      if (pending.win) this.disposeWindow(pending.win);
      throw error;
    } finally {
      this.creating = undefined;
    }
  }

  open(): boolean {
    if (this.rootWindow && !this.rootWindow.isDestroyed()) {
      if (this.rootWindow.isMinimized()) this.rootWindow.restore();
      this.rootWindow.show();
      this.rootWindow.focus();
      this.rootWindow.moveTop?.();
      return true;
    }

    if (this.rootWindow) this.closeAll();
    let win: BrowserWindow;
    try {
      win = this.createWindow({
        width: 1024,
        height: 720,
        minWidth: 640,
        minHeight: 480,
        title: "카카오게임즈 보안센터",
        autoHideMenuBar: true,
        show: true,
        ...(this.options.icon ? { icon: this.options.icon } : {}),
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          partition: KAKAO_PARTITION,
          additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
        },
      });
    } catch (error) {
      logger.error("[SecurityCenter] Failed to open window:", safeLaunchError(error));
      return false;
    }

    this.rootWindow = win;
    win.show();
    win.focus();
    win.moveTop?.();

    void win.loadURL(KAKAO_SECURITY_CENTER_URL).catch((error) => {
      if (!win.isDestroyed() && !isAbortedNavigationError(error)) {
        logger.error(
          "[SecurityCenter] Failed to load URL:",
          safeLaunchError(error),
        );
        if (this.rootWindow === win) this.closeAll();
      }
    });

    return true;
  }

  claimCreatedWindow(win: BrowserWindow): boolean {
    if (this.windows.has(win)) return true;

    if (this.creating && !this.creating.win && !win.isDestroyed()) {
      this.creating.win = win;
      this.registerWindow(win);
      return true;
    }

    return false;
  }

  owns(win: BrowserWindow | null | undefined): boolean {
    return !!win && this.windows.has(win) && !win.isDestroyed();
  }

  ownsId(windowId: number): boolean {
    for (const win of this.windows) {
      if (!win.isDestroyed() && win.id === windowId) return true;
    }
    return false;
  }

  findByWebContentsId(webContentsId: number): BrowserWindow | null {
    for (const win of this.windows) {
      if (
        !win.isDestroyed() &&
        !win.webContents.isDestroyed() &&
        win.webContents.id === webContentsId
      ) {
        return win;
      }
    }
    return null;
  }

  getWindow(): BrowserWindow | null {
    return this.rootWindow && !this.rootWindow.isDestroyed()
      ? this.rootWindow
      : null;
  }

  closeAll(): void {
    const targets = Array.from(this.windows).reverse();
    // Invalidate pending starter requests before any "closed" callback can run.
    this.creating = undefined;
    this.rootWindow = null;
    this.windows.clear();
    for (const win of targets) this.disposeWindow(win);
  }

  private disposeWindow(win: BrowserWindow): void {
    this.windows.delete(win);
    if (win.isDestroyed()) return;
    try {
      // A page's beforeunload must not keep an authenticated window alive.
      win.destroy();
    } catch (error) {
      logger.error("[SecurityCenter] Failed to close window:", safeLaunchError(error));
      if (!win.isDestroyed()) {
        try {
          win.close();
        } catch (closeError) {
          logger.error("[SecurityCenter] Close failed:", safeLaunchError(closeError));
        }
      }
    }
  }

  private registerWindow(win: BrowserWindow): void {
    if (this.windows.has(win)) return;
    this.windows.add(win);

    // A dead renderer can leave a blank BrowserWindow that open() would reuse.
    win.webContents.on("render-process-gone", () => {
      if (!this.owns(win)) return;
      if (win === this.rootWindow) this.closeAll();
      else this.disposeWindow(win);
    });

    // window.open checks alone do not cover form targets or HTTP redirects.
    const checkNavigation = (event: { url: string; preventDefault(): void }) => {
      if (!this.owns(win) || !isAllowedSecurityCenterPopupUrl(event.url)) {
        event.preventDefault();
      }
    };
    win.webContents.on("will-frame-navigate", checkNavigation);
    win.webContents.on("will-redirect", checkNavigation);

    win.webContents.setWindowOpenHandler((details) => {
      if (!this.owns(win)) return { action: "deny" };
      if (isKakaoStarterUrl(details.url)) {
        this.options.onStarterProtocol?.(win, details.url);
        return { action: "deny" };
      }

      if (!isAllowedSecurityCenterPopupUrl(details.url)) {
        return { action: "deny" };
      }

      const hasExplicitSize = /\b(?:width|height)\s*=/i.test(
        details.features || "",
      );

      return {
        action: "allow",
        createWindow: (options) => {
          if (!this.owns(win)) throw new Error("Security center opener closed");
          const inheritedWebPreferences = { ...options.webPreferences };
          delete inheritedWebPreferences.preload;
          const inheritedArgs = Array.isArray(
            inheritedWebPreferences.additionalArguments,
          )
            ? inheritedWebPreferences.additionalArguments
            : [];
          const additionalArguments = inheritedArgs.includes(
            SECURITY_CENTER_WINDOW_ARG,
          )
            ? inheritedArgs
            : [...inheritedArgs, SECURITY_CENTER_WINDOW_ARG];

          const popup = this.createWindow(
            {
              ...options,
              ...(!hasExplicitSize ? { width: 1024, height: 720 } : {}),
              minWidth: 360,
              minHeight: 360,
              autoHideMenuBar: true,
              show: true,
              ...(this.options.icon ? { icon: this.options.icon } : {}),
              webPreferences: {
                ...inheritedWebPreferences,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                webSecurity: true,
                allowRunningInsecureContent: false,
                partition: KAKAO_PARTITION,
                additionalArguments,
              },
            },
            win,
          );
          if (!popup.isDestroyed()) {
            popup.show();
            popup.focus();
            popup.moveTop?.();
          }
          return popup.webContents;
        },
      };
    });

    win.on("closed", () => {
      this.windows.delete(win);
      if (this.rootWindow === win) {
        this.closeAll();
      }
      this.options.onWindowClosed?.();
    });
  }
}

export function registerKakaoSecurityCenterIpc(options: {
  getMainWindow: () => BrowserWindow | null | undefined;
  canOpen: () => boolean;
  manager: Pick<KakaoSecurityCenterWindowManager, "open">;
}): void {
  ipcMain.handle("account:open-security-center", (event) => {
    if (!launcherOwner(event, options.getMainWindow()) || !options.canOpen()) return false;
    return options.manager.open();
  });
}
