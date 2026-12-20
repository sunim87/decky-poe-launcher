import { CONFIG_KEYS } from "../../shared/config";
import {
  ACTIVE_GAMES,
  AppConfig,
  GameInstallPaths,
  SERVICE_CHANNELS,
} from "../../shared/types";
import { eventBus } from "../events/EventBus";
import {
  AppContext,
  ConfigChangeEvent,
  EventType,
  GameStatusChangeEvent,
} from "../events/types";
import {
  getGameStatus,
  shouldPreserveRuntimeGameStatus,
} from "../state/GameStatusStore";
import { GAME_CLIENTS, processMatchesGameContext } from "../utils/game-process-context";
import { areSameInstallPath } from "../utils/install-path";
import { logger } from "../utils/logger";
import {
  GameInstallationStatus,
  getGameInstallationStatus,
} from "../utils/registry";

export interface GameInstallStatusContext {
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
}


export const GAME_INSTALL_STATUS_CONTEXTS: readonly GameInstallStatusContext[] =
  SERVICE_CHANNELS.flatMap((serviceId) =>
    ACTIVE_GAMES.map((gameId) => ({ gameId, serviceId })),
  );

export const shouldReconcileGameInstallStatusOnConfigChange = (
  event: ConfigChangeEvent,
) =>
  event.payload.key === CONFIG_KEYS.ACTIVE_GAME ||
  event.payload.key === CONFIG_KEYS.SERVICE_CHANNEL ||
  event.payload.key === CONFIG_KEYS.GAME_INSTALL_PATHS;

const getPathValue = (
  value: unknown,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
) => {
  if (!value || typeof value !== "object") return "";

  const servicePaths = (value as Partial<GameInstallPaths>)[serviceId];
  if (!servicePaths || typeof servicePaths !== "object") return "";

  const installPath = servicePaths[gameId];
  return typeof installPath === "string" ? installPath : "";
};

const getChangedGameInstallPathContexts = (
  oldValue: unknown,
  newValue: unknown,
): GameInstallStatusContext[] =>
  GAME_INSTALL_STATUS_CONTEXTS.filter(
    ({ serviceId, gameId }) => {
      const path = getPathValue(newValue, serviceId, gameId);
      if (path !== getPathValue(oldValue, serviceId, gameId)) return true;
      if (!path) return false;
      // Resolving a shared folder conflict also unblocks the unchanged title.
      const other = gameId === "POE1" ? "POE2" : "POE1";
      const before = getPathValue(oldValue, serviceId, other);
      const after = getPathValue(newValue, serviceId, other);
      if (before === after) return false;
      // A mapped-drive alias cannot be resolved by string comparison here.
      // Retry the blocked sibling rather than scanning every game on changes.
      return getGameStatus(gameId, serviceId).status === "install_check_blocked" ||
        areSameInstallPath(path, before) !== areSameInstallPath(path, after);
    },
  );

export const getGameInstallStatusContextsForConfigChange = (
  event: ConfigChangeEvent,
  context: AppContext,
): GameInstallStatusContext[] => {
  if (event.payload.key === CONFIG_KEYS.GAME_INSTALL_PATHS) {
    return getChangedGameInstallPathContexts(
      event.payload.oldValue,
      event.payload.newValue,
    );
  }

  if (
    event.payload.key === CONFIG_KEYS.ACTIVE_GAME ||
    event.payload.key === CONFIG_KEYS.SERVICE_CHANNEL
  ) {
    const config = context.getConfig() as AppConfig;
    return [{ gameId: config.activeGame, serviceId: config.serviceChannel }];
  }

  return [];
};

const mapInstallationStatusToRunStatus = (
  installationStatus: GameInstallationStatus,
) =>
  installationStatus === "uninstalled"
    ? "uninstalled"
    : installationStatus === "unknown"
      ? "install_check_blocked"
      : "idle";

const getInstallCheckErrorPayload = (
  installationStatus: GameInstallationStatus,
) =>
  installationStatus === "unknown"
    ? { errorCode: "INSTALL_CHECK_UNKNOWN" }
    : {};

const isGameProcessRunning = (
  context: AppContext,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
) => {
  const watcher = context.processWatcher;
  if (!watcher) return false;
  if (serviceId === "Kakao Games" &&
      watcher.isProcessRunning(gameId === "POE2" ? "POE2_Launcher.exe" : "POE_Launcher.exe")) {
    return true;
  }
  return GAME_CLIENTS[serviceId].some((name) =>
    watcher.isProcessRunning(name, (info) => processMatchesGameContext(info, { gameId, serviceId })),
  );
};

const emitGameStatus = async (
  context: AppContext,
  payload: GameStatusChangeEvent["payload"],
) => {
  await eventBus.emit<GameStatusChangeEvent>(
    EventType.GAME_STATUS_CHANGE,
    context,
    payload,
  );
};

// One token per supported game and service. A newer check supersedes an
// in-flight result (for example after the installer exits or a path is edited).
const latestChecks = new Map<string, symbol>();

export const reconcileGameInstallStatus = async (
  context: AppContext,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  options: { reason?: string } = {},
) => {
  const label = `${gameId} (${serviceId})`;
  const check = Symbol();
  latestChecks.set(label, check);
  const reason = options.reason ? `; reason=${options.reason}` : "";

  const currentStatus = getGameStatus(gameId, serviceId);
  // The process watcher owns the short handoff between patcher and client.
  if (currentStatus.status === "stopping" || shouldPreserveRuntimeGameStatus(currentStatus)) {
    logger.log(
      `[GameInstallStatus] Preserving active runtime status for ${label}: ${currentStatus.status}${reason}`,
    );
    return;
  }

  if (isGameProcessRunning(context, serviceId, gameId)) {
    logger.log(
      `[GameInstallStatus] Game ${label} is currently running. Emitting running status${reason}.`,
    );
    await emitGameStatus(context, { gameId, serviceId, status: "running" });
    return;
  }

  logger.log(
    `[GameInstallStatus] Checking installation for ${label}${reason}.`,
  );
  let installationStatus: GameInstallationStatus;
  try {
    installationStatus = await getGameInstallationStatus(serviceId, gameId);
  } catch {
    // The startup scan is sequential. A failed drive or config write for one
    // title must not abort the scan or offer to reinstall an existing game.
    if (latestChecks.get(label) !== check) return;
    logger.warn(`[GameInstallStatus] Failed to verify ${label}${reason}`);
    installationStatus = "unknown";
  }
  if (latestChecks.get(label) !== check) return;

  const latestStatus = getGameStatus(gameId, serviceId);
  if (latestStatus.status === "stopping" || shouldPreserveRuntimeGameStatus(latestStatus)) {
    logger.log(
      `[GameInstallStatus] Preserving active runtime status after install check for ${label}: ${latestStatus.status}${reason}`,
    );
    return;
  }

  // Only consult the watcher's in-memory map. A process may have appeared
  // during slow drive I/O before its status event reached the cache.
  if (isGameProcessRunning(context, serviceId, gameId)) {
    await emitGameStatus(context, { gameId, serviceId, status: "running" });
    return;
  }

  await emitGameStatus(context, {
    gameId,
    serviceId,
    status: mapInstallationStatusToRunStatus(installationStatus),
    ...getInstallCheckErrorPayload(installationStatus),
  });
};
