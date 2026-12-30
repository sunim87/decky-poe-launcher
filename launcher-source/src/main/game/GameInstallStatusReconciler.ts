import { checkGameInstallStatus } from "./GameInstallStatusCheck";
import { CONFIG_KEYS } from "../../shared/config";
import { ACTIVE_GAMES, SERVICE_CHANNELS } from "../../shared/types";
import { getGameStatus } from "../state/GameStatusStore";
import { areSameInstallPath } from "../utils/install-path";
import { getGameInstallationStatus } from "../utils/registry";

import type { AppConfig, GameInstallPaths } from "../../shared/types";
import type { AppContext, ConfigChangeEvent } from "../events/types";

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
      // Resolving a shared folder conflict also unblocks the unchanged title.
      const other = gameId === "POE1" ? "POE2" : "POE1";
      const before = getPathValue(oldValue, serviceId, other);
      const after = getPathValue(newValue, serviceId, other);
      // A blocked registry-only install has no saved path until the other
      // game's conflicting registration is moved or cleared.
      if (before === after || (!path && !before)) return false;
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

export const reconcileGameInstallStatus = (
  context: AppContext,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  options: { reason?: string } = {},
) => checkGameInstallStatus(getGameInstallationStatus, context, serviceId, gameId, options);
