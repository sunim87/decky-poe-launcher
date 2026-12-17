import { spawn } from "node:child_process";

import { AppConfig } from "../../../shared/types";
import { beginLauncherHistory } from "../../game/bug-report";
import {failed,scope} from "../../game/failure-report";
import { prepareUnixHelper } from "../../game/frame-generation";
import { graphicsCacheArgs } from "../../game/graphics-cache";
import { LaunchPreparation } from "../../game/launch-preparation";
import { checkPatchStorage } from "../../game/patch-storage";
import { beginReportRun,recordRun } from "../../game/report-session";
import { logger } from "../../utils/logger";
import { getGameInstallPath, verifyGameInstallPath } from "../../utils/registry";
import { isWineEnvironment } from "../../utils/wine";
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

    const prep = new LaunchPreparation("설치 경로 조회");
    beginLauncherHistory(activeGame, "GGG", prep);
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

      prep.enter("게임 파일 확인");
      const client = await verifyGameInstallPath(serviceChannel, installPath);
      if (client.status !== "valid")
        throw new Error(client.error || "게임 실행 파일을 찾을 수 없습니다.");
      const fullPath = client.executablePath;
      logger.log(`[StartPoeGggHandler] Executing: ${fullPath}`);

      step="실행 전 저장소";
      prep.enter("패치 저장소 검사");
      await beginReportRun(installPath,activeGame,"GGG").catch(()=>undefined);
      await checkPatchStorage(installPath);

      step="게임 시작";
      prep.enter("실행 도우미 준비");
      // Undo the launcher's inherited THP policy for GGG without adding a
      // Kakao frame generation profile. Unmanaged launches stay direct.
      const base = process.env.POE_LAUNCHER_BASE;
      const launch =
        process.env.POE_LAUNCHER_THP_DISABLED === "1" &&
        base?.startsWith("/") && !base.includes("\n") &&
        isWineEnvironment()
          ? await prepareUnixHelper({ ...process.env }, fullPath, activeGame)
          : undefined;
      const env = launch?.env ?? process.env;
      prep.enter("그래픽 캐시 확인");
      const cacheArgs = await graphicsCacheArgs(activeGame, env, installPath, "GGG");
      const command = launch ? "C:\\windows\\system32\\start.exe" : fullPath;
      const args = launch
        ? [
            "/wait",
            "/unix",
            "/bin/bash",
            launch.helper,
            launch.workingDirectory,
            fullPath,
            ...cacheArgs,
          ]
        : cacheArgs;
      prep.enter("게임 프로세스 시작");
      const gameProcess = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        cwd: installPath, // Set working directory to installation folder
        ...(launch && { env }),
      });

      await new Promise<void>((resolve, reject) => {
        gameProcess.once("error", reject);
        gameProcess.once("spawn", resolve);
      });
      prep.done();
      recordRun(installPath,activeGame,"GGG",env,"",launch?.helper,"normal",cacheArgs.length > 0);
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
      prep.problem(e);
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
