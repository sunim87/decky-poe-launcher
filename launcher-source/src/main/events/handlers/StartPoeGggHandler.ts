import { spawn } from "node:child_process";

import { AppConfig } from "../../../shared/types";
import {failed,scope} from "../../game/failure-report";
import { checkPatchStorage } from "../../game/patch-storage";
import { graphicsCacheArgs } from "../../game/graphics-cache";
import { beginLauncherHistory } from "../../game/bug-report";
import { beginReportRun,recordRun } from "../../game/report-session";
import { logger } from "../../utils/logger";
import { getGameInstallPath, verifyGameInstallPath } from "../../utils/registry";
import { eventBus } from "../EventBus";
import {
  AppContext,
  EventHandler,
  EventType,
  GameStatusChangeEvent,
  UIEvent,
} from "../types";

export const StartPoeGggHandler: EventHandler<UIEvent> = {
  id: "StartPoeGggHandler",
  targetEvent: EventType.UI_GAME_START_CLICK,

  condition: (event, context: AppContext) => {
    const config = context.getConfig() as AppConfig;
    const serviceId = event.payload?.serviceId ?? config.serviceChannel;
    return serviceId === "GGG";
  },

  handle: async (event, context) => {
    const config = context.getConfig() as AppConfig;
    const activeGame = event.payload?.gameId ?? config.activeGame;
    const serviceChannel = event.payload?.serviceId ?? config.serviceChannel;

    beginLauncherHistory(activeGame, "GGG");
    logger.log(`[StartPoeGggHandler] Starting ${activeGame} for GGG...`);

    // 1. Notify Preparing
    eventBus.emit<GameStatusChangeEvent>(
      EventType.GAME_STATUS_CHANGE,
      context,
      {
        gameId: activeGame,
        serviceId: serviceChannel,
        status: "preparing",
      },
    );

    let step:Parameters<typeof failed>[0]="실행 경로";
    try {
      // 2. Resolve Installation Path
      const installPath = await getGameInstallPath(serviceChannel, activeGame);

      if (!installPath) {
        throw new Error("Could not resolve game installation path.");
      }

      // 3. Notify Processing
      eventBus.emit<GameStatusChangeEvent>(
        EventType.GAME_STATUS_CHANGE,
        context,
        {
          gameId: activeGame,
          serviceId: serviceChannel,
          status: "processing",
        },
      );

      const client = await verifyGameInstallPath(serviceChannel, installPath);
      if (client.status !== "valid")
        throw new Error(client.error || "게임 실행 파일을 찾을 수 없습니다.");
      const fullPath = client.executablePath;
      logger.log(`[StartPoeGggHandler] Executing: ${fullPath}`);

      step="실행 전 저장소";
      await beginReportRun(installPath,activeGame,"GGG").catch(()=>undefined);
      await checkPatchStorage(installPath);

      step="게임 시작";
      // 5. Spawn Process
      const cacheArgs = await graphicsCacheArgs(activeGame, process.env);
      const gameProcess = spawn(fullPath, cacheArgs, {
        detached: true,
        stdio: "ignore",
        cwd: installPath, // Set working directory to installation folder
      });

      await new Promise<void>((resolve, reject) => {
        gameProcess.once("error", reject);
        gameProcess.once("spawn", resolve);
      });
      recordRun(installPath,activeGame,"GGG",process.env,"",undefined,"normal",cacheArgs.length > 0);
      gameProcess.unref(); // Allow the parent to exit independently

      // 6. Notify Running (Initial)
      // ProcessWatcher will officially confirm 'running' status once it detects the PID.
      eventBus.emit<GameStatusChangeEvent>(
        EventType.GAME_STATUS_CHANGE,
        context,
        {
          gameId: activeGame,
          serviceId: serviceChannel,
          status: "running",
        },
      );
    } catch (e) {
      failed(step,e,scope(activeGame,"GGG"));
      logger.error("[StartPoeGggHandler] Launch failed:", e);
      eventBus.emit<GameStatusChangeEvent>(
        EventType.GAME_STATUS_CHANGE,
        context,
        {
          gameId: activeGame,
          serviceId: serviceChannel,
          status: "error",
          errorCode: "LAUNCH_FAILED",
        },
      );
    }
  },
};
