import { rmSync, writeFileSync } from "node:fs";

import { AppConfig } from "../../../shared/types";
import { onKakaoClientStart } from "../../game/poe1-navigation";
import { observeClient } from "../../game/report-session";
import { getGameStatus, updateGameStatusCache } from "../../state/GameStatusStore";
import { GAME_CLIENTS, gameFromPath, processMatchesGameContext } from "../../utils/game-process-context";
import { logger } from "../../utils/logger";
import { isWineEnvironment } from "../../utils/wine";
import { eventBus } from "../EventBus";
import {
  AppContext,
  EventHandler,
  EventType,
  GameStatusChangeEvent,
  ProcessEvent,
} from "../types";

// --- Callback Definitions ---

type ProcessCallback = (
  event: ProcessEvent,
  context: AppContext,
) => void | Promise<void>;

interface ProcessStrategy {
  processName: string;
  onStart?: ProcessCallback;
  onStop?: ProcessCallback;
}

// --- Helper: Status Emitters ---

const releaseTimers = new Map<number, ReturnType<typeof setTimeout>>();
const activeGames = new Set<string>();
const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();

const emitGameStatus = (
  context: AppContext,
  gameId: AppConfig["activeGame"],
  serviceId: AppConfig["serviceChannel"],
  status: "running" | "idle" | "stopping",
) => {
  const key = `${gameId}/${serviceId}`;
  clearTimeout(stopTimers.get(key));
  stopTimers.delete(key);
  if (status === "stopping") {
    stopTimers.set(key, setTimeout(() => {
      const stillRunning = hasGameProcess(context, gameId, serviceId);
      emitGameStatus(context, gameId, serviceId, stillRunning ? "running" : "idle");
    }, 3000));
  }
  if (isWineEnvironment()) {
    const wasRunning = activeGames.size > 0;
    if (status === "running") activeGames.add(key);
    if (status === "idle") activeGames.delete(key);
    const running = activeGames.size > 0;
    if (running !== wasRunning) {
      const state = process.env.POE_GAMEPAD_STATE;
      if (state?.startsWith("/")) {
        const pauseFile = `Z:${state.replace(/\//g, "\\")}.paused`;
        try {
          if (running) writeFileSync(pauseFile, "");
          else rmSync(pauseFile, { force: true });
        } catch (error) {
          logger.warn(`[GameProcess] Could not update gamepad pause state: ${error}`);
        }
      }
      try {
        context.gameUi?.onRunningChange(running);
      } catch {
        // Preserve the idle transition and tray recovery if recreation fails.
        logger.warn("[GameProcess] Could not update launcher window visibility.");
      }
    }
  }
  // A GGG retry can change status during the previous client's stop grace.
  // Release the old client's UI and input above, but preserve the new launch.
  if (status === "idle" && getGameStatus(gameId, serviceId).status !== "stopping") return;
  const payload = updateGameStatusCache({ gameId, serviceId, status });
  eventBus.emit<GameStatusChangeEvent>(
    EventType.GAME_STATUS_CHANGE,
    context,
    payload,
  );
};

// ...

// --- State for Inference ---
let lastDetectedKakaoLauncher: "POE1" | "POE2" | null = null;

const getKakaoGameId = (event: ProcessEvent): AppConfig["activeGame"] => {
  return event.payload.gameId ?? gameFromPath(event.payload.path ?? "") ?? lastDetectedKakaoLauncher ?? "POE2";
};

const inferGggGameId = (event: ProcessEvent) =>
  event.payload.gameId ?? gameFromPath(event.payload.path ?? "");

const isProcessRunningForContext = (
  context: AppContext,
  processName: string,
  target: {
    gameId: AppConfig["activeGame"];
    serviceId: AppConfig["serviceChannel"];
  },
  excludePid?: number,
) => {
  return context.processWatcher?.isProcessRunning?.(
    processName,
    (info: {
      pid: number;
      name: string;
      path: string;
      gameId?: AppConfig["activeGame"];
      serviceId?: AppConfig["serviceChannel"];
    }) => {
      if (excludePid !== undefined && info.pid === excludePid) {
        return false;
      }

      return processMatchesGameContext(info, target);
    },
  );
};

// Every executable that can pause the launcher also keeps it paused through
// a handoff, including a Kakao patch launcher that outlives its bootstrap.
function hasGameProcess(
  context: AppContext,
  gameId: AppConfig["activeGame"],
  serviceId: AppConfig["serviceChannel"],
  excludePid?: number,
) {
  const running = (name: string) =>
    isProcessRunningForContext(context, name, { gameId, serviceId }, excludePid);
  return GAME_CLIENTS[serviceId].some(running) ||
    (serviceId === "Kakao Games" && running(gameId === "POE1" ? "POE_Launcher.exe" : "POE2_Launcher.exe"));
}

function clientStrategy(
  serviceId: AppConfig["serviceChannel"],
  processName: string,
): ProcessStrategy {
  const identify = serviceId === "Kakao Games" ? getKakaoGameId : inferGggGameId;
  return {
    processName,
    onStart: (event, context) => {
      const gameId = identify(event);
      if (!gameId) return;
      if (serviceId === "Kakao Games") lastDetectedKakaoLauncher = gameId;
      emitGameStatus(context, gameId, serviceId, "running");
    },
    onStop: (event, context) => {
      const gameId = identify(event);
      if (!gameId) return;
      if (!hasGameProcess(context, gameId, serviceId, event.payload.pid))
        emitGameStatus(context, gameId, serviceId, "stopping");
    },
  };
}

function kakaoLauncherStrategy(gameId: AppConfig["activeGame"]): ProcessStrategy {
  const serviceId = "Kakao Games";
  return {
    processName: gameId === "POE1" ? "POE_Launcher.exe" : "POE2_Launcher.exe",
    onStart: (_event, context) => {
      lastDetectedKakaoLauncher = gameId;
      emitGameStatus(context, gameId, serviceId, "running");
    },
    onStop: (event, context) => {
      if (!hasGameProcess(context, gameId, serviceId, event.payload.pid))
        emitGameStatus(context, gameId, serviceId, "stopping");
    },
  };
}

const PROCESS_STRATEGIES: ProcessStrategy[] = [
  kakaoLauncherStrategy("POE2"),
  kakaoLauncherStrategy("POE1"),
  ...GAME_CLIENTS["Kakao Games"].map((name) => clientStrategy("Kakao Games", name)),
  ...GAME_CLIENTS.GGG.map((name) => clientStrategy("GGG", name)),
];

// --- Exported List for Watcher ---
export const SUPPORTED_PROCESS_NAMES = PROCESS_STRATEGIES.map(
  (s) => s.processName,
);

const isTargetProcess = (name: string) => {
  return SUPPORTED_PROCESS_NAMES.some(
    (n) => n.toLowerCase() === name.toLowerCase(),
  );
};

// --- Handlers ---

export const GameProcessStartHandler: EventHandler<ProcessEvent> = {
  id: "GameProcessStartHandler",
  targetEvent: EventType.PROCESS_START,

  condition: (event) => isTargetProcess(event.payload.name),

  handle: async (event, context) => {
    const processName = event.payload.name.toLowerCase();
    const strategy = PROCESS_STRATEGIES.find(
      (s) => s.processName.toLowerCase() === processName,
    );

    if (strategy && processName.startsWith("pathofexile")) {
      const kakao = processName.endsWith("_kg.exe");
      const game = kakao ? getKakaoGameId(event) : inferGggGameId(event);
      if (kakao && game) onKakaoClientStart(game, event.payload.pid);
      if (game) observeClient(game, kakao ? "Kakao" : "GGG", event.payload.pid, true);
    }
    if (strategy?.onStart) {
      await strategy.onStart(event, context);
    }

    if (strategy && isWineEnvironment() && processName.startsWith("pathofexile") &&
        (context.releaseLaunchWindows || context.gameUi)) {
      const kakao = processName.endsWith("_kg.exe");
      const gameId = kakao ? getKakaoGameId(event) : inferGggGameId(event);
      if (!gameId) return;
      const serviceId = kakao ? "Kakao Games" : "GGG";
      const key = gameId + "/" + serviceId;
      const pid = event.payload.pid;
      clearTimeout(releaseTimers.get(pid));
      releaseTimers.set(pid, setTimeout(() => {
        releaseTimers.delete(pid);
        if (!activeGames.has(key) ||
            !context.processWatcher?.isProcessRunning(processName, info =>
              info.pid === pid && processMatchesGameContext(info, { gameId, serviceId }))) return;
        try {
          context.closeSecurityCenter?.();
        } catch {
          logger.warn("[Memory] Security center cleanup skipped.");
        }
        try {
          if (kakao) context.releaseLaunchWindows?.(gameId);
        } catch (error) {
          logger.warn("[Memory] Launch window cleanup skipped", error);
        }
        // GameUi rechecks all remaining windows before releasing the renderer.
        try {
          context.gameUi?.release();
        } catch (error) {
          logger.warn("[Memory] Main window cleanup skipped", error);
        }
      }, 10000));
    }

    // Closing the Steam shortcut under Proton ends the game session.
    if (!isWineEnvironment() && context.getConfig("quitOnGameStart") === true) {
      const window = context.mainWindow;
      if (window && !window.isDestroyed()) window.close();
    }
  },
};

export const GameProcessStopHandler: EventHandler<ProcessEvent> = {
  id: "GameProcessStopHandler",
  targetEvent: EventType.PROCESS_STOP,

  condition: (event) => isTargetProcess(event.payload.name),

  handle: async (event, context) => {
    const processName = event.payload.name.toLowerCase();
    const strategy = PROCESS_STRATEGIES.find(
      (s) => s.processName.toLowerCase() === processName,
    );

    if (strategy && processName.startsWith("pathofexile")) {
      const kakao = processName.endsWith("_kg.exe");
      const game = kakao ? getKakaoGameId(event) : inferGggGameId(event);
      if (game) observeClient(game, kakao ? "Kakao" : "GGG", event.payload.pid, false);
      // Drop old readiness before Wine can reuse this PID. The main process
      // can now see the remaining client if the bootstrap overlapped it.
      context.onClientStopped?.(event.payload.pid);
    }
    clearTimeout(releaseTimers.get(event.payload.pid));
    releaseTimers.delete(event.payload.pid);
    if (strategy?.onStop) {
      await strategy.onStop(event, context);
    }
  },
};
