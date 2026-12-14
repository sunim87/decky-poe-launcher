import path from "node:path";

import { app, Menu, Tray } from "electron";

import { triggerUpdateCheck } from "../events/handlers/UpdateHandler";
import { AppContext } from "../events/types";
import { logger } from "../utils/logger";

class TrayManager {
  private static instance: TrayManager;
  private tray: Tray | null = null;
  private restoreWindow?: () => void;
  private context: AppContext | null = null;

  private constructor() {}

  public static getInstance(): TrayManager {
    if (!TrayManager.instance) {
      TrayManager.instance = new TrayManager();
    }
    return TrayManager.instance;
  }

  public init(context: AppContext, restoreWindow: () => void) {
    this.restoreWindow = restoreWindow;
    this.context = context;
    this.createTray();
  }

  public destroy() {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy();
    }
    this.tray = null;
  }

  private createTray() {
    if (this.tray) return;

    try {
      const iconPath = path.join(process.env.VITE_PUBLIC as string, "icon.ico");
      this.tray = new Tray(iconPath);
      this.tray.setToolTip("POE2 Unofficial Launcher");

      this.updateContextMenu();

      // Double click to open
      this.tray.on("double-click", () => {
        this.showMainWindow();
      });
    } catch (error) {
      logger.error("[Tray] Failed to create tray icon:", error);
    }
  }

  private updateContextMenu() {
    if (!this.tray) return;

    const contextMenu = Menu.buildFromTemplate([
      {
        label: "Open Launcher",
        click: () => this.showMainWindow(),
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          app.quit();
        },
      },
    ]);

    this.tray.setContextMenu(contextMenu);
  }

  public updateTitle(title: string) {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.setToolTip(title);
    }
  }

  private showMainWindow() {
    const win = this.context?.mainWindow;
    if (!win) {
      this.restoreWindow?.();
      return;
    }
    if (!win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();

      // [Trigger] Check for updates silently when window is restored from tray
      if (this.context) {
        triggerUpdateCheck(this.context, true);
      }
    }
  }
}

export const trayManager = TrayManager.getInstance();
