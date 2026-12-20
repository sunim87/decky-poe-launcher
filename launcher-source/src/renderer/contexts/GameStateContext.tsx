/* eslint-disable react-refresh/only-export-components */
import React, {
  createContext,
  useContext,
  useState,
  useRef,
  useEffect,
  ReactNode,
  useCallback,
} from "react";

import { GameStatusState } from "../../shared/types";

interface GameStateContextValue {
  gameStatusMap: Record<string, GameStatusState>;
  getActiveGameState: (gameId: string, serviceId: string) => GameStatusState;
  syncGameState: (gameId: string, serviceId: string) => Promise<void>;
}

export const GameStateContext = createContext<GameStateContextValue | null>(
  null,
);

export function GameStateProvider({ children }: { children: ReactNode }) {
  const [gameStatusMap, setGameStatusMap] = useState<
    Record<string, GameStatusState>
  >({});
  const pendingSync = useRef(new Map<string, symbol>());

  // Listen to remote changes
  useEffect(() => {
    if (window.electronAPI?.onGameStatusUpdate) {
      const cleanup = window.electronAPI.onGameStatusUpdate((statusState) => {
        const key = `${statusState.gameId}_${statusState.serviceId}`;
        // An older idle snapshot must not undo a pushed launch status.
        pendingSync.current.delete(key);
        setGameStatusMap((prev) => ({
          ...prev,
          [key]: statusState,
        }));
      });
      return cleanup;
    }
  }, []);

  // Sync initial state on demand
  const syncGameState = useCallback(
    async (gameId: string, serviceId: string) => {
      if (window.electronAPI?.getGameStatus) {
        const key = `${gameId}_${serviceId}`;
        const request = Symbol();
        pendingSync.current.set(key, request);
        try {
          const status = await window.electronAPI.getGameStatus(
            gameId,
            serviceId,
          );
          if (pendingSync.current.get(key) !== request) return;
          setGameStatusMap((prev) => ({ ...prev, [key]: status }));
        } catch (error) {
          if (pendingSync.current.get(key) !== request) return;
          // Never reuse an old installation check when the new one failed.
          setGameStatusMap((prev) => {
            if (!prev[key]) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          console.error("Failed to sync game state:", error);
        } finally {
          if (pendingSync.current.get(key) === request) {
            pendingSync.current.delete(key);
          }
        }
      }
    },
    [],
  );

  const getActiveGameState = useCallback(
    (gameId: string, serviceId: string) => {
      return (
        gameStatusMap[`${gameId}_${serviceId}`] || {
          gameId,
          serviceId,
          status: "idle",
        }
      );
    },
    [gameStatusMap],
  );

  return (
    <GameStateContext.Provider
      value={{ gameStatusMap, getActiveGameState, syncGameState }}
    >
      {children}
    </GameStateContext.Provider>
  );
}

export function useGameState() {
  const context = useContext(GameStateContext);
  if (!context) {
    throw new Error("useGameState must be used within GameStateProvider");
  }
  return context;
}
