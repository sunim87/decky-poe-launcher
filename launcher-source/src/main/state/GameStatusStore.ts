import { AppConfig, GameStatusState, RunStatus } from "../../shared/types";

const gameStatusCache: Record<string, GameStatusState> = {};
// Keep the wall time for the UI. An NTP correction during a launch must not
// consume or extend the process discovery window. No extra fields cross IPC.
const statusStarts = new WeakMap<GameStatusState, number>();

export function gameStatusAgeMs(state: GameStatusState) {
  const start = statusStarts.get(state);
  return start === undefined
    ? Math.max(0, Date.now() - (state.timestamp ?? 0))
    : performance.now() - start;
}

export const getGameStatusKey = (gameId: string, serviceId: string) =>
  `${gameId}_${serviceId}`;

export const updateGameStatusCache = (
  statusState: GameStatusState,
): GameStatusState => {
  const now = Date.now();
  const payload: GameStatusState = {
    ...statusState,
    timestamp: statusState.timestamp ?? now,
  };
  statusStarts.set(payload, statusStarts.get(statusState) ??
    performance.now() - Math.max(0, now - (statusState.timestamp ?? now)));

  gameStatusCache[getGameStatusKey(payload.gameId, payload.serviceId)] =
    payload;

  return payload;
};

export const getGameStatus = (
  gameId: string,
  serviceId: string,
): GameStatusState => {
  return (
    gameStatusCache[getGameStatusKey(gameId, serviceId)] || {
      gameId: gameId as AppConfig["activeGame"],
      serviceId: serviceId as AppConfig["serviceChannel"],
      status: "idle",
      timestamp: Date.now(),
    }
  );
};

export const getAllGameStatuses = (): GameStatusState[] =>
  Object.values(gameStatusCache);

export const isLaunchBlockingStatus = (status: RunStatus): boolean =>
  status === "preparing" ||
  status === "processing" ||
  status === "authenticating" ||
  status === "ready" ||
  status === "running";

export const shouldPreserveRuntimeGameStatus = (
  statusState: GameStatusState,
): boolean => isLaunchBlockingStatus(statusState.status);

export const isProcessExpectedStatus = (status: RunStatus): boolean =>
  status === "ready" || status === "running";

export const isAutomationWindowDependentStatus = (status: RunStatus): boolean =>
  status === "preparing" ||
  status === "processing" ||
  status === "authenticating";

export const shouldResetStatusOnAutomationWindowClosed = (
  status: RunStatus,
  hasMatchingProcess: boolean,
): boolean => {
  // A process may already be tracked while the last web status is still
  // in flight. Only its stop event may release that game.
  return !hasMatchingProcess &&
    (isAutomationWindowDependentStatus(status) || status === "ready");
};

export const resetGameStatusCacheForTests = () => {
  for (const key of Object.keys(gameStatusCache)) {
    delete gameStatusCache[key];
  }
};
