import {
  getKakaoGameStartUrlCandidates,
  type KakaoGameId,
} from "../../../shared/kakao-url-policy";
import { beginLauncherHistory } from "../../game/bug-report";
import { currentKakaoAttempt, watchKakao } from "../../game/poe1-navigation";
import { extractKakaoMaintenanceInfoFromWebContents } from "../../kakao/maintenance-info";
import {
  getGameStatus,
  isAutomationWindowDependentStatus,
} from "../../state/GameStatusStore";
import { logger } from "../../utils/logger";
import { isWineEnvironment } from "../../utils/wine";
import { eventBus } from "../EventBus";
import { EventType } from "../types";

import type { AppConfig } from "../../../shared/types";
import type {
  EventHandler,
  GameStatusChangeEvent,
  KakaoMaintenanceDetectedEvent,
  UIEvent,
} from "../types";
import type { BrowserWindow } from "electron";

function isAborted(error: unknown) {
  const e = error as { code?: unknown; errno?: unknown } | undefined;
  return (
    e?.code === "ERR_ABORTED" ||
    e?.code === -3 ||
    e?.errno === -3 ||
    /ERR_ABORTED/.test(String(error))
  );
}

export function kakaoStartHandler(gameId: KakaoGameId): EventHandler<UIEvent> {
  const serviceId = "Kakao Games";
  const id =
    gameId === "POE1" ? "StartPoe1KakaoHandler" : "StartPoe2KakaoHandler";

  return {
    id,
    targetEvent: EventType.UI_GAME_START_CLICK,
    condition(event, context) {
      const config = context.getConfig() as AppConfig;
      return (
        (event.payload?.gameId ?? config.activeGame) === gameId &&
        (event.payload?.serviceId ?? config.serviceChannel) === serviceId
      );
    },

    async handle(_event, context) {
      const previous = currentKakaoAttempt();
      // The old client's 3-second shutdown reconciliation can still publish
      // idle or running. Do not open another login page in that interval.
      const state = getGameStatus(gameId, serviceId).status;
      if (previous?.pending || state === "ready" || state === "running" || state === "stopping")
        return;
      const attempt = watchKakao(gameId);
      const prep = attempt.preparation;
      beginLauncherHistory(gameId, "Kakao", prep);
      if (
        previous &&
        previous.gameId !== gameId &&
        isAutomationWindowDependentStatus(
          getGameStatus(previous.gameId, serviceId).status,
        )
      ) {
        void eventBus.emit<GameStatusChangeEvent>(
          EventType.GAME_STATUS_CHANGE,
          context,
          {
            gameId: previous.gameId,
            serviceId,
            status: "idle",
          },
        );
      }

      const status = (value: "preparing" | "processing" | "error" | "idle") =>
        eventBus.emit<GameStatusChangeEvent>(
          EventType.GAME_STATUS_CHANGE,
          context,
          {
            gameId,
            serviceId,
            status: value,
            ...(value === "error" ? { errorCode: "URL_LOAD_FAILED" } : {}),
          },
        );
      const fail = (error?: unknown) => {
        if (!attempt.navigating()) return;
        prep.problem(error, "URL_LOAD_FAILED");
        attempt.cancel();
        logger.error(
          "[" + id + "] Kakao start page did not hand off to the game.",
        );
        void status("error");
      };

      context.disableValidationMode();
      void status("preparing");
      let win: BrowserWindow;
      try {
        win = context.ensureGameWindow({ service: serviceId });
        if (!win || win.isDestroyed()) return fail();
        context.gameWindow = win;
        global.setNavigationTrigger?.(
          win.webContents.id,
          "GAME_START_" + gameId,
        );

        // POE1 validation and launch can differ only by the hash. Like a
        // POE2 relaunch, force a fresh preload without losing the session.
        if (isWineEnvironment()) {
          prep.enter("카카오 페이지 초기화");
          attempt.resetting = true;
          await win.loadURL("about:blank");
          attempt.resetting = false;
        }
      } catch (error) {
        return fail(error);
      }

      const live = () => attempt.navigating() && !win.isDestroyed();
      let loaded = false;
      let lastError: unknown;
      for (const candidate of getKakaoGameStartUrlCandidates(gameId)) {
        if (!live()) return;
        prep.enter("카카오 시작 페이지");
        try {
          await win.loadURL(candidate.url);
          loaded = true;
          break;
        } catch (error) {
          if (!live()) return;
          lastError = error;
          // Electron also aborts ordinary loads. Confirm a real handoff,
          // not just ERR_ABORTED. Never wait for a successful navigation.
          if (gameId === "POE1" || isAborted(error)) {
            if (await attempt.handedOff()) return;
            if (!live()) return;
            // A redirect can reach a new page while loadURL for the opener
            // aborts. Its own live deadline now governs login or cancellation.
            if (attempt.pageTimerActive) return;
            // A login or verification popup may have replaced navigation.
            // Its user interaction must not be subject to the launch timer.
            const popup = context.getActiveAutomationWindow?.();
            if (
              popup &&
              !popup.isDestroyed() &&
              context.isForcedVisible?.(popup.id) &&
              popup.isVisible() &&
              popup.webContents.getURL() !== "about:blank"
            ) {
              prep.enter("사용자 입력 대기");
              return;
            }
          }
          if (!live()) return;
          logger.warn("[" + id + "] Kakao start page load interrupted.");
        }
      }
      if (!live()) return;
      if (!loaded) return fail(lastError);

      prep.enter("서비스 점검 확인");
      try {
        const maintenance = await extractKakaoMaintenanceInfoFromWebContents(
          win.webContents,
        );
        if (!live()) return;
        if (maintenance) {
          prep.enter("서비스 점검 중");
          context.hideAutomationWindow?.(win, "kakao-maintenance-detected");
          await eventBus.emit<KakaoMaintenanceDetectedEvent>(
            EventType.KAKAO_MAINTENANCE_DETECTED,
            context,
            { ...maintenance, gameId, serviceId },
          );
          if (live()) {
            attempt.cancel();
            void status("idle");
          }
          return;
        }

        logger.log("[" + id + "] URL Loaded. Sending execute-game-start...");
        if (getGameStatus(gameId, serviceId).status === "preparing") {
          void status("processing");
        }
        prep.enter("카카오 실행 자동화");
        win.webContents.send("execute-game-start", { gameId, serviceId });
      } catch (error) {
        fail(error);
      }
    },
  };
}
