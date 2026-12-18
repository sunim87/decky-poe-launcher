import { ipcMain } from "electron";

import { eventBus } from "../events/EventBus";
import { EventType } from "../events/types";
import { currentDocument } from "../kakao/navigation";
import { getGameStatus } from "../state/GameStatusStore";

import type { AppContext, GameStatusChangeEvent } from "../events/types";
import type { SessionContext } from "../game/GameSessionTracker";

interface RegisterGameStatusIpcOptions {
  getAppContext: () => AppContext | undefined;
  getWindowContext: (webContentsId: number) => SessionContext | undefined;
}

export function registerGameStatusIpc({
  getAppContext,
  getWindowContext,
}: RegisterGameStatusIpcOptions) {
  ipcMain.handle(
    "game:get-status",
    (_event, gameId: string, serviceId: string) => {
      return getGameStatus(gameId, serviceId);
    },
  );

  ipcMain.on(
    "game-status-update",
    (event, status: unknown) => {
      const appContext = getAppContext();
      if (!appContext || !currentDocument(event)) return;
      // A reused login page can still have the previous game's sessionStorage.
      // Only the current click's windows may advance these two web stages.
      const owner = getWindowContext(event.sender.id);
      if (!owner || (status !== "authenticating" && status !== "ready")) return;

      eventBus.emit<GameStatusChangeEvent>(
        EventType.GAME_STATUS_CHANGE,
        appContext,
        { ...owner, status },
      );
    },
  );
}
