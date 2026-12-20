import { BrowserWindow } from "electron";

import { safeLaunchError } from "../../game/launch-preparation";
import { kakaoLauncherGame } from "../../utils/game-process-context";
import { logger } from "../../utils/logger";
import { EventHandler, EventType, ProcessEvent } from "../types";

function logUnloadFailure(error: unknown) {
  logger.error("[CleanupHandler] Failed to unload URL.", safeLaunchError(error));
}

export const CleanupLauncherWindowHandler: EventHandler<ProcessEvent> = {
  id: "CleanupLauncherWindowHandler",
  targetEvent: EventType.PROCESS_START,

  condition: (event) => !!kakaoLauncherGame(event.payload.name),

  handle: async (event, context) => {
    const game = kakaoLauncherGame(event.payload.name);
    if (!game || !context.getNavigationTrigger) return;

    // A delayed patcher can overlap a manual login or a different game's
    // launch. Only touch pages attributed to the detected game.
    const trigger = "GAME_START_" + game;
    for (const win of BrowserWindow.getAllWindows()) {
      if (win === context.mainWindow || win === context.debugWindow || win.isDestroyed()) continue;
      try {
        if (context.getNavigationTrigger(win.webContents.id) !== trigger) continue;
        if (win === context.gameWindow) {
          if (context.hideAutomationWindow) context.hideAutomationWindow(win, "patch-launcher-start");
          else win.hide();
          // ProcessWatcher awaits this handler. A hung navigation must not
          // block the next client or delay hiding a future login page.
          void win.loadURL("about:blank").catch(logUnloadFailure);
        } else {
          win.close();
        }
      } catch (error) {
        logUnloadFailure(error);
      }
    }
  },
};
