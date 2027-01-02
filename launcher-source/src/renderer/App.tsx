/* eslint-disable import-x/order */
import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from "react";

import {
  getFrameGenerationMode,
  toggleFrameGenerationMode,
} from "../shared/frame-generation";
import { CONFIG_KEYS, DEFAULT_CONFIG } from "../shared/config";
import {
  AppConfig,
  RunStatus,
  NewsItem,
  NewsCategory,
  NewsOpenMode,
  ChangelogItem,
  UpdateStatus,
  PatchProgress,
  ThemeDefinition,
  KakaoMaintenanceInfo,
  KakaoGameStarterMigrationRequest,
  GameInstallPathDiagnostics,
  GameRemovalPreview,
  GameRemovalResult,
} from "../shared/types";
import { GGG_DOWNLOAD_URLS, SUPPORT_URLS } from "../shared/urls";

import "./App.css";
import iconGithub from "./assets/icon-github.svg";
import bannerBottom from "./assets/layout/banner-bottom.png";
import bgPoe from "./assets/poe1/bg-keepers.png";
import bgPoe2 from "./assets/poe2/bg-forest.webp";
import GameSelector from "./components/GameSelector";
import GameStartButton from "./components/GameStartButton";
import ChangelogModal from "./components/modals/ChangelogModal";
import FontCatalogModal from "./components/modals/FontCatalogModal";
import GamePathDiagnosticModal, { type GameSetupState } from "./components/modals/GamePathDiagnosticModal";
import FontManagerModal from "./components/modals/FontManagerModal";
import FontMigrationModal from "./components/modals/FontMigrationModal";
import { ForcedRepairModal } from "./components/modals/ForcedRepairModal";
import KakaoMaintenanceModal from "./components/modals/KakaoMaintenanceModal";
import KakaoStarterMigrationModal from "./components/modals/KakaoStarterMigrationModal";
import KakaoStarterUacModal from "./components/modals/KakaoStarterUacModal";
import MigrationModal from "./components/modals/MigrationModal";
import NoticeModal from "./components/modals/NoticeModal";
import { OnboardingModal } from "./components/modals/OnboardingModal";
import { PatchFixModal } from "./components/modals/PatchFixModal";
import { PatchReservationModal } from "./components/modals/PatchReservationModal";
import NewsDashboard from "./components/news/NewsDashboard";
import NewsSection from "./components/news/NewsSection";
import OfficialLinkButtons from "./components/OfficialLinkButtons";
import ServiceChannelSelector from "./components/ServiceChannelSelector";
import SettingsModal from "./components/settings/SettingsModal";
import SupportLinks from "./components/SupportLinks";
import ThemeRevalidator from "./components/ThemeRevalidator";
import TitleBar from "./components/TitleBar";
import UpdateModal from "./components/UpdateModal";
import { useGameState } from "./contexts/GameStateContext";
import { VersionService, RemoteVersions } from "./services/VersionService";
import { needsPathRecheck } from "./utils/game-path-protection";
import { getGameStartButtonLabel } from "./utils/game-start-label";
import { logger } from "./utils/logger";
import { applyThemeColors, DEFAULT_THEME_COLORS } from "./utils/theme";

// Status Message Configuration Interface
interface StatusMessageConfig {
  message: string;
  timeout: number; // -1 for infinite (sticky), otherwise duration in ms
}

type KakaoMaintenanceModalInfo = KakaoMaintenanceInfo & {
  gameId: AppConfig["activeGame"];
  serviceId: "Kakao Games";
};

type GamePathModalMode = "conflict" | "missing" | "diagnostic";

type GamePathModalState = {
  mode: GamePathModalMode;
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
  diagnostics: GameInstallPathDiagnostics | null;
  busy: boolean;
  recheck?: boolean;
  installing?: boolean;
  installError?: string;
  checkingRemoval?: boolean;
  removalPreview?: Extract<GameRemovalPreview, { ok: true }>;
  removalMessage?: string;
  errorMessage?: string;
  highlightManual?: boolean;
  showRegistrySyncConfirm?: boolean;
  showRegistryClearConfirm?: boolean;
  manualSaveToastId?: number;
};

type GamePathSource = "config" | "registry";

async function selectedPathDiagnostics(
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  recheck = false,
) {
  const diagnostics = recheck
    ? await window.electronAPI.getGameInstallPathDiagnostics(serviceId, gameId, true)
    : await window.electronAPI.getGameInstallPathDiagnostics(serviceId, gameId);
  if (diagnostics.serviceId !== serviceId || diagnostics.gameId !== gameId) {
    throw new Error("선택한 게임과 경로 확인 결과가 다릅니다.");
  }
  return diagnostics;
}

// Status Message Mapping (Configuration)
const STATUS_MESSAGES: Record<RunStatus, StatusMessageConfig> = {
  idle: { message: "", timeout: 0 }, // [Updated] Clean idle state
  uninstalled: { message: "설치된 게임을 찾을 수 없습니다.", timeout: -1 }, // Sticky
  install_check_blocked: {
    message: "설치 경로 확인이 차단되었습니다.",
    timeout: -1,
  },
  preparing: { message: "실행 절차 준비 중...", timeout: 3000 },
  processing: { message: "실행 절차 진행 중...", timeout: 3000 },
  authenticating: { message: "지정 PC 확인 중...", timeout: 3000 },
  ready: { message: "게임 실행 준비 완료! 잠시 후 실행됩니다.", timeout: 3000 },
  running: { message: "게임 실행 중", timeout: -1 }, // Sticky
  stopping: { message: "게임이 종료되었습니다.", timeout: 0 }, // Shown during transition
  error: { message: "실행 오류 발생", timeout: 3000 },
};

const DEV_NOTICE_SOURCE = {
  game: "POE1",
  service: "GGG",
  category: "dev-notice",
} as const;

const NEWS_REFRESH_SOURCES: Array<{
  game: AppConfig["activeGame"];
  service: AppConfig["serviceChannel"];
  category: NewsCategory;
}> = [
  DEV_NOTICE_SOURCE,
  { game: "POE1", service: "GGG", category: "notice" },
  { game: "POE1", service: "GGG", category: "patch-notes" },
  { game: "POE2", service: "GGG", category: "notice" },
  { game: "POE2", service: "GGG", category: "patch-notes" },
  { game: "POE1", service: "Kakao Games", category: "notice" },
  { game: "POE1", service: "Kakao Games", category: "patch-notes" },
  { game: "POE2", service: "Kakao Games", category: "notice" },
  { game: "POE2", service: "Kakao Games", category: "patch-notes" },
];

const formatNewsRefreshTime = (lastUpdatedAt: number | null) => {
  if (!lastUpdatedAt) {
    return "마지막 확인: 아직 확인 전";
  }

  const time = new Date(lastUpdatedAt).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });

  return `마지막 확인: ${time}`;
};

const formatUnknownError = (error: unknown) => {
  return error instanceof Error ? error.message : String(error);
};

const getGamePathSaveErrorMessage = (
  verification: string,
  fallback?: string,
) => {
  if (verification === "missing") {
    return fallback || "선택한 폴더에서 게임 실행 파일을 찾을 수 없습니다.";
  }

  if (verification === "unknown") {
    return "선택한 폴더의 실행 파일을 확인할 수 없습니다.";
  }

  return fallback || "게임 경로를 저장하지 못했습니다.";
};

const NEWS_OPEN_MODE_OPTIONS: Array<{
  mode: NewsOpenMode;
  icon: string;
  label: string;
}> = [
  { mode: "inline", icon: "view_agenda", label: "목록에서 펼치기" },
  { mode: "modal", icon: "open_in_full", label: "팝업으로 열기" },
];

// Session-level flags or refs

// --- 🛠️ Testing Scenarios (Toggle as needed) ---
// "DELAYED"   : Crash after 2 seconds (Child component)
// "IMMEDIATE" : Crash immediately during App render
// "NULL_REF"  : Crash due to null reference during render
// "NONE"      : No crash
const TEST_CRASH_MODE = (import.meta.env.VITE_TEST_CRASH_MODE || "NONE") as
  "DELAYED" | "IMMEDIATE" | "NULL_REF" | "NONE";

const TestCrashComponent = () => {
  const [shouldCrash, setShouldCrash] = useState(false);

  useEffect(() => {
    if (TEST_CRASH_MODE !== "DELAYED") return;
    const timer = setTimeout(() => {
      setShouldCrash(true);
    }, 2000);
    return () => clearTimeout(timer);
  }, []);

  if (shouldCrash) {
    throw new Error(
      "REAL CASE TEST: A child component (TestCrashComponent) has crashed after 2 seconds.\n\n" +
        "This confirms the ErrorBoundary works and the FatalErrorModal appears over the UI.",
    );
  }

  return null;
};

const resumingAfterGame = new URLSearchParams(window.location.search).get("resume") === "1";

function App() {
  // 1. [TEST] Immediate Crash Scenario
  if (TEST_CRASH_MODE === "IMMEDIATE") {
    throw new Error(
      "IMMEDIATE CRASH TEST: App component crashed right at the start of rendering.\n\n" +
        "This specifically verifies that the main.tsx Root ErrorBoundary can handle failures even before App mounts.",
    );
  }

  // 2. [TEST] Null Reference Scenario
  if (TEST_CRASH_MODE === "NULL_REF") {
    const badData = null as unknown as { property_of_null: string };
    console.log(badData.property_of_null); // Explicit crash
  }

  // Configuration State (Unified)
  const [config, setConfigState] = useState<AppConfig>(DEFAULT_CONFIG);
  const [isConfigLoaded, setIsConfigLoaded] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [configError, setConfigError] = useState("");
  const [graphicsAction, setGraphicsAction] = useState<
    "fsr" | "dx12" | "engine" | "sound" | null
  >(null);
  const [graphicsError, setGraphicsError] = useState("");
  const graphicsBusy = graphicsAction !== null;
  const graphicsPending = useRef(false);
  const selectionPending = useRef(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectorRevision, resetSelector] = useState(0);
  const makoUsesDx12 = config.serviceChannel === "Kakao Games";

  const { gameStatusMap, getActiveGameState, syncGameState } = useGameState();
  const statusKey = `${config.activeGame}_${config.serviceChannel}`;
  const [statusAttempt, setStatusAttempt] = useState(0);
  // POE2 → POE1 → POE2 can overlap three checks. Matching the game alone
  // must not make an earlier POE2 result count for the latest selection.
  const statusRequest = useMemo(
    () => ({ key: statusKey, attempt: statusAttempt }),
    [statusKey, statusAttempt],
  );
  const [checkedRequest, setCheckedRequest] = useState<typeof statusRequest | null>(null);
  const statusPending = checkedRequest !== statusRequest;
  const hasStatus = !!gameStatusMap[statusKey];
  const repairPending = useRef(false);
  const [requestingRepair, setRequestingRepair] = useState(false);
  const [gamePathModalState, setGamePathModalState] =
    useState<GamePathModalState | null>(null);
  const changingPath = useRef(false);
  // Keep one result per game so switching the dialog cannot mix them up.
  const [setupStates, setSetupStates] = useState<Record<string, GameSetupState | undefined>>({});
  // A late diagnostic reply must not issue a second IPC (especially setup)
  // after the launcher view has been released. Main owns any active deletion.
  useEffect(() => () => { changingPath.current = false; }, []);
  const [patchModalState, setPatchModalState] = useState<{
    isOpen: boolean;
    mode: "confirm" | "progress" | "done" | "error";
    gameId?: string;
    serviceId?: string;
    progress?: PatchProgress;
    autoStart?: boolean;
  }>({ isOpen: false, mode: "confirm" });
  const activeGameStatus = useMemo(() => {
    return getActiveGameState(config.activeGame, config.serviceChannel);
  }, [config.activeGame, config.serviceChannel, getActiveGameState]);

  // The start IPC is fire-and-forget. Cover input arriving before the first
  // status event, including a simultaneous controller and touch activation.
  const startRequest = useRef<typeof activeGameStatus | null>(null);
  const [requestedFrom, setRequestedFrom] = useState<
    typeof activeGameStatus | null
  >(null);
  const awaitingStart = requestedFrom === activeGameStatus;
  useEffect(() => {
    if (!awaitingStart) return;
    // If the main process ignored the request, allow a retry.
    const timer = window.setTimeout(() => {
      startRequest.current = null;
      setRequestedFrom(null);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [awaitingStart, requestedFrom]);
  const preparingGame =
    activeGameStatus.status === "preparing" ||
    activeGameStatus.status === "processing" ||
    activeGameStatus.status === "authenticating" ||
    activeGameStatus.status === "ready";
  const controlsLocked =
    requestingRepair ||
    patchModalState.isOpen ||
    !!gamePathModalState ||
    selectionBusy ||
    graphicsBusy ||
    !isConfigLoaded ||
    awaitingStart ||
    (config.serviceChannel === "Kakao Games" && preparingGame);
  const isLocked = () =>
    controlsLocked ||
    repairPending.current ||
    changingPath.current ||
    selectionPending.current ||
    graphicsPending.current ||
    startRequest.current === activeGameStatus;

  // The settings modal may close before the INI write finishes. Both entry
  // points must keep game launch and other graphics changes locked until then.
  const changeGraphics = async <
    K extends "fsrLiteEnabled" | "frameGenerationMode" | "poe1QuietSoundEnabled",
  >(
    key: K,
    value: AppConfig[K],
  ) => {
    if (isLocked() || !window.electronAPI) return;
    graphicsPending.current = true;
    setGraphicsAction(
      key === "fsrLiteEnabled"
        ? "fsr"
        : key === "poe1QuietSoundEnabled"
          ? "sound"
          : value === "mako" && makoUsesDx12
            ? "dx12"
            : "engine",
    );
    setGraphicsError("");
    try {
      await window.electronAPI.setConfig(key, value);
      setConfigState((previous) => ({ ...previous, [key]: value }));
    } catch (error) {
      const message = formatUnknownError(error);
      setGraphicsError(message);
      return message;
    } finally {
      graphicsPending.current = false;
      setGraphicsAction(null);
    }
  };

  // [SteamDeck] 덱 전용 UI(lsfg 토글 등) 노출 여부
  const [isSteamDeck, setIsSteamDeck] = useState(false);
  const [releaseVisuals, setReleaseVisuals] = useState(false);
  const [launcherVisible, setLauncherVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const syncVisibility = () => setLauncherVisible(!document.hidden);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);
  useEffect(() => {
    window.electronAPI
      ?.isSteamDeck?.()
      .then((value) => setIsSteamDeck(Boolean(value)))
      .catch(() => setIsSteamDeck(false));
  }, []);
  const currentNewsOpenMode: NewsOpenMode =
    config.newsOpenMode === "modal" ? "modal" : "inline";

  const [poe1Theme, setPoe1Theme] = useState<
    | (ThemeDefinition & { assets: Record<string, string>; isRemote: boolean })
    | null
  >(null);
  const [poe2Theme, setPoe2Theme] = useState<
    | (ThemeDefinition & { assets: Record<string, string>; isRemote: boolean })
    | null
  >(null);

  const [isThemesSynced, setIsThemesSynced] = useState(false);

  const activeTheme = useMemo(() => {
    return (config?.activeGame === "POE1" ? poe1Theme : poe2Theme) || null;
  }, [config?.activeGame, poe1Theme, poe2Theme]);

  // Patch Reservation State
  const [isPatchReservationOpen, setIsPatchReservationOpen] = useState(false);

  // UI States (Local only)
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isFontModalOpen, setIsFontModalOpen] = useState(false);
  const [isFontCatalogOpen, setIsFontCatalogOpen] = useState(false);
  const [settingsFocusId, setSettingsFocusId] = useState<string | undefined>(
    undefined,
  );
  const shownGamePathConflictKeysRef = useRef<Set<string>>(new Set());

  const [bgImage, setBgImage] = useState(bgPoe);
  const [bgOpacity, setBgOpacity] = useState(1);

  // [New] Theme Settings Version to trigger Effects
  const [themeVersion, setThemeVersion] = useState(0);

  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false);
  const [isMigrationModalOpen, setIsMigrationModalOpen] = useState(false); // [UAC Migration]
  const [isKakaoStarterUacModalOpen, setIsKakaoStarterUacModalOpen] =
    useState(false);
  const [kakaoStarterMigrationRequest, setKakaoStarterMigrationRequest] =
    useState<KakaoGameStarterMigrationRequest | null>(null);
  const [kakaoMaintenanceInfo, setKakaoMaintenanceInfo] =
    useState<KakaoMaintenanceModalInfo | null>(null);
  const [isFontMigrationOpen, setIsFontMigrationOpen] = useState(false);

  const isFontMigrationBlockedByRunningGame = useMemo(() => {
    return (
      getActiveGameState(config.activeGame, "Kakao Games").status ===
        "running" ||
      getActiveGameState(config.activeGame, "GGG").status === "running"
    );
  }, [config.activeGame, getActiveGameState]);

  // The context's synthetic idle fallback is not an installation check.
  useEffect(() => {
    if (!isConfigLoaded) return;
    let current = true;
    void syncGameState(config.activeGame, config.serviceChannel).then(() => {
      if (current) setCheckedRequest(statusRequest);
    });
    return () => { current = false; };
  }, [config.activeGame, config.serviceChannel, syncGameState, isConfigLoaded, statusRequest]);

  useEffect(() => {
    if (!isFontMigrationOpen) return;
    syncGameState(config.activeGame, "Kakao Games");
    syncGameState(config.activeGame, "GGG");
  }, [config.activeGame, isFontMigrationOpen, syncGameState]);

  useEffect(() => {
    if (!isConfigLoaded || !window.electronAPI || gamePathModalState || selectionBusy) return;

    const serviceId = config.serviceChannel;
    const gameId = config.activeGame;
    const contextKey = `${serviceId}:${gameId}`;
    if (shownGamePathConflictKeysRef.current.has(contextKey)) return;

    let canceled = false;
    selectedPathDiagnostics(serviceId, gameId)
      .then((diagnostics) => {
        // A game or channel change can still be waiting for the config IPC.
        // Never let its previous conflict replace a newly opened path dialog.
        if (canceled || selectionPending.current || changingPath.current) return;

        const hasUsablePath =
          diagnostics.config.verification === "valid" ||
          diagnostics.registry.verification === "valid";
        if (
          !diagnostics.hasPathConflict ||
          diagnostics.isPathConflictAcknowledged ||
          !hasUsablePath
        ) {
          return;
        }

        shownGamePathConflictKeysRef.current.add(contextKey);
        setGamePathModalState({
          mode: "conflict",
          serviceId,
          gameId,
          diagnostics,
          busy: false,
        });
      })
      .catch((error) => {
        logger.warn(
          `[App] Failed to check game path conflict: ${formatUnknownError(error)}`,
        );
      });

    return () => {
      canceled = true;
    };
  }, [
    isConfigLoaded,
    config.activeGame,
    config.serviceChannel,
    config.gameInstallPaths,
    gamePathModalState,
    selectionBusy,
  ]);

  // Active Status Message State
  const [activeMessage, setActiveMessage] = useState<string>("");

  const isFirstMount = useRef(true);

  // Changelog State
  const [changelogs, setChangelogs] = useState<ChangelogItem[] | null>(null);
  const [versionRange, setVersionRange] = useState<{
    old?: string;
    new?: string;
  }>({});
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);

  // [New] Global Event Listener for Changelog
  useEffect(() => {
    const handleShowChangelogs = (event: Event) => {
      const customEvent = event as CustomEvent<ChangelogItem[] | null>;
      setChangelogs(customEvent.detail);
      setVersionRange({}); // Clear version range for generic changelog display
      setIsChangelogOpen(true);
    };

    window.addEventListener("SHOW_CHANGELOGS", handleShowChangelogs);
    return () => {
      window.removeEventListener("SHOW_CHANGELOGS", handleShowChangelogs);
    };
  }, []);
  const prevStatusRef = useRef<RunStatus>("idle");

  // Update State
  // Update State (Using object for richer metadata)
  const [updateState, setUpdateState] = useState<UpdateStatus>({
    state: "idle",
  });

  // Changelog Listener
  useEffect(() => {
    const offChangelog = window.electronAPI?.onShowChangelog?.((data) => {
      // Handle both old (array only) and new (object) payload for safety
      if (Array.isArray(data)) {
        setChangelogs(data);
        setVersionRange({});
      } else {
        setChangelogs(data.changelogs);
        setVersionRange({ old: data.oldVersion, new: data.newVersion });
      }
      setIsChangelogOpen(true);
    });

    // [New] Event Listener for Font Manager
    const handleOpenFontModal = () => setIsFontModalOpen(true);
    window.addEventListener("open-font-manager-modal", handleOpenFontModal);

    return () => {
      offChangelog?.();
      window.removeEventListener(
        "open-font-manager-modal",
        handleOpenFontModal,
      );
    };
  }, []);

  // Forced Repair Modal State
  const [isForcedRepairOpen, setIsForcedRepairOpen] = useState(false);
  useEffect(() => {
    setIsForcedRepairOpen(false);
  }, [config.activeGame, config.serviceChannel]);
  const [repairVersionInfo, setRepairVersionInfo] = useState<{
    version: string;
    webRoot: string;
    timestamp: string | number;
  } | null>(null);

  // === Remote Version State ===
  // Sources: main process RemoteVersionResolver (master socket -> gh-pages fallback),
  // refreshed on window focus (10-min TTL). Renderer just listens.
  const [remoteVersions, setRemoteVersions] = useState<RemoteVersions | null>(
    null,
  );

  useEffect(() => {
    const games: AppConfig["activeGame"][] = ["POE1", "POE2"];
    let active = true;
    const applyEntry = (entry: {
      gameId: AppConfig["activeGame"];
      webRoot: string;
      version: string;
      fetchedAt: number;
    }) => {
      if (!active) return;
      setRemoteVersions((prev) => {
        const current = prev?.[entry.gameId];
        if (current && current.timestamp >= entry.fetchedAt) return prev;
        return {
          ...prev,
          [entry.gameId]: {
            version: entry.version,
            webRoot: entry.webRoot,
            timestamp: entry.fetchedAt,
          },
        };
      });
    };

    // Push updates when main refreshes the cache (e.g. window regains focus).
    const unsubscribe = window.electronAPI.remoteVersion.onUpdated(
      (payload) => {
        applyEntry(payload);
      },
    );

    // A slow or failed lookup must not block the other game's repair menu.
    for (const gameId of games) {
      void window.electronAPI.remoteVersion.resolve(gameId)
        .then((entry) => {
          if (entry?.gameId === gameId) applyEntry(entry);
        })
        .catch(() => {
          if (active) logger.warn(`[App] Remote version unavailable for ${gameId}`);
        });
    }

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  // Handle Manual Force Repair Request (from SupportLinks)
  const handleForcedRepairRequest = useCallback(
    (versionInfo: {
      version: string;
      webRoot: string;
      timestamp: string | number;
    }) => {
      setRepairVersionInfo(versionInfo);
      setIsForcedRepairOpen(true);
    },
    [],
  );

  const handleForcedRepairConfirm = useCallback(
    async (manualVersion: string) => {
      if (repairPending.current || controlsLocked || selectionPending.current || graphicsPending.current) return;
      repairPending.current = true;
      setRequestingRepair(true);

      // Try to get remote web root for this game to help main process
      const remoteInfo = VersionService.getRemoteVersionForGame(
        remoteVersions,
        config.activeGame,
      );

      let started = false;
      try {
        started = await window.electronAPI.triggerForceRepair(
          config.serviceChannel,
          config.activeGame,
          manualVersion,
          remoteInfo?.webRoot,
        );
      } catch {
        // The same recovery prompt covers a rejected or unsuccessful IPC.
      } finally {
        repairPending.current = false;
        setRequestingRepair(false);
        setIsForcedRepairOpen(false);
      }
      if (!started) {
        setPatchModalState(prev => prev.isOpen ? prev : {
          isOpen: true,
          mode: "error",
          progress: {
            status: "error", total: 0, current: 0, files: [], overallProgress: 0,
            error: "복구를 시작하지 못했습니다. 진행 중인 게임이나 작업이 끝난 뒤 설치 경로와 패치 버전을 확인해 주세요.",
          },
        });
      }
    },
    [config.serviceChannel, config.activeGame, remoteVersions, controlsLocked],
  );

  // [UAC Migration] Listener
  useEffect(() => {
    if (window.electronAPI) {
      const cleanups: Array<() => void> = [];

      if (window.electronAPI.onUacMigrationRequest) {
        cleanups.push(
          window.electronAPI.onUacMigrationRequest(() => {
            setIsMigrationModalOpen(true);
          }),
        );
      }

      if (window.electronAPI.onKakaoStarterUacRequest) {
        cleanups.push(
          window.electronAPI.onKakaoStarterUacRequest(() => {
            setIsKakaoStarterUacModalOpen(true);
          }),
        );
      }

      if (window.electronAPI.onKakaoStarterMigrationRequest) {
        cleanups.push(
          window.electronAPI.onKakaoStarterMigrationRequest((request) => {
            setKakaoStarterMigrationRequest(request);
          }),
        );
      }

      if (window.electronAPI.onKakaoMaintenanceDetected) {
        cleanups.push(
          window.electronAPI.onKakaoMaintenanceDetected((info) => {
            setKakaoMaintenanceInfo(info);
          }),
        );
      }

      // Signal to Main that Renderer is ready to receive UAC migration requests
      if (!resumingAfterGame) window.electronAPI.reportUacMigrationReady();

      return () => {
        cleanups.forEach((cleanup) => cleanup());
      };
    }
  }, []);

  // [Font Migration] 부팅 시 구버전 변조 폰트 감지 → 안내
  // 적용된 커스텀 폰트가 없으면 main에서 prompt=false 반환(스키마만 기록).
  useEffect(() => {
    if (resumingAfterGame) return;
    let cancelled = false;
    (async () => {
      try {
        const { prompt } = await window.electronAPI.font.checkMigration();
        if (!cancelled && prompt) setIsFontMigrationOpen(true);
      } catch {
        // 실패 시 안내 생략 (다음 부팅에 재시도)
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleFontMigrationConfirm = async () => {
    await window.electronAPI.font.completeMigration();
    setIsFontMigrationOpen(false);
  };

  const handleMigrationConfirm = () => {
    window.electronAPI?.confirmUacMigration();
    setIsMigrationModalOpen(false);
  };

  const handleMigrationCancel = () => {
    setIsMigrationModalOpen(false);
  };

  const handleKakaoStarterUacConfirm = async () => {
    const success =
      (await window.electronAPI?.confirmKakaoStarterUacBypass()) === true;
    if (success) {
      setIsKakaoStarterUacModalOpen(false);
    }
    return success;
  };

  const handleKakaoStarterUacDecline = async () => {
    await window.electronAPI?.declineKakaoStarterUacBypass();
    setIsKakaoStarterUacModalOpen(false);
  };

  const handleOpenKakaoStarterInstaller = async () => {
    return (
      (await window.electronAPI?.openKakaoGamesStarterInstaller()) === true
    );
  };

  const handleUninstallDaumGameStarter = async () => {
    return (await window.electronAPI?.uninstallDaumGameStarter()) === true;
  };

  const handleCloseKakaoStarterMigration = () => {
    setKakaoStarterMigrationRequest(null);
    void window.electronAPI?.dismissKakaoStarterMigrationPrompt();
  };

  // Launcher Title State (Managed by Main Process via Events)
  const [appTitle, setAppTitle] = useState<string | undefined>(undefined);
  const [isTopCenterTitlebarHovered, setIsTopCenterTitlebarHovered] =
    useState(false);

  useEffect(() => {
    if (window.electronAPI?.onTitleUpdated) {
      const cleanup = window.electronAPI.onTitleUpdated((newTitle) => {
        setAppTitle(newTitle);
      });
      window.electronAPI.requestTitleUpdate();
      return cleanup;
    }
  }, []);

  useEffect(() => {
    return window.electronAPI?.onTopCenterTitlebarHover?.(
      setIsTopCenterTitlebarHovered,
    );
  }, []);

  // Keep IPC out of state updaters. Closing cancels once and ignores queued
  // progress until the next explicit repair request from main.
  const patchPhase = useRef<"confirm" | "progress" | null>(null);
  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;
    let clearMessage: ReturnType<typeof setTimeout> | undefined;
    const offProgress = api.onPatchProgress?.((progress) => {
      if (patchPhase.current !== "progress") return;
      const isDone = progress.status === "done";
      if (isDone || progress.status === "error") patchPhase.current = null;
      if (isDone) {
        const message = "패치 복구가 완료되었습니다. 이제 게임을 실행할 수 있습니다.";
        setActiveMessage(message);
        clearTimeout(clearMessage);
        clearMessage = setTimeout(() => {
          setActiveMessage((text) => (text === message ? "" : text));
        }, 5000);
      }
      setPatchModalState((prev) => ({
        ...prev,
        mode: isDone ? "done" : progress.status === "error" ? "error" : "progress",
        isOpen: true,
        progress,
      }));
    });
    const offShow = api.onShowPatchFixModal?.((data) => {
      if (patchPhase.current === "progress") return;
      const mode = data.autoStart ? "progress" : "confirm";
      patchPhase.current = mode;
      setPatchModalState({ ...data, isOpen: true, mode });
    });
    const offReservation = api.onShowPatchReservationModal?.(() => {
      setIsPatchReservationOpen(true);
    });
    return () => {
      clearTimeout(clearMessage);
      offProgress?.();
      offShow?.();
      offReservation?.();
    };
  }, []);

  const handlePatchConfirm = useCallback(() => {
    if (patchPhase.current !== "confirm") return;
    patchPhase.current = "progress";
    setPatchModalState((prev) => ({
      ...prev,
      mode: "progress",
      progress: {
        status: "waiting",
        overallProgress: 0,
        total: 0,
        current: 0,
        files: [],
      },
    }));
    window.electronAPI.triggerManualPatchFix();
  }, []);

  const handlePatchCancel = useCallback(() => {
    if (!patchPhase.current) return;
    patchPhase.current = null;
    setPatchModalState((prev) => ({ ...prev, isOpen: false }));
    // "나중에 하기" must also release the pending manual request in main.
    window.electronAPI.triggerPatchCancel();
  }, []);

  const handlePatchClose = useCallback(() => {
    setPatchModalState((prev) => ({ ...prev, isOpen: false }));
  }, []);

  // Update Check Effect
  useEffect(() => {
    if (window.electronAPI) {
      // Listen for update status
      const unsubscribe = window.electronAPI.onUpdateStatusChange((status) => {
        logger.log("[App] Update status:", status);
        setUpdateState(status);

        // A renderer restored after gameplay may receive only the latest
        // progress or completion, without the original "available" event.
        if ((status.state === "available" || status.state === "downloading" ||
             status.state === "downloaded") && !status.isSilent) {
          setIsUpdateModalOpen(true);
        } else if (status.state === "idle" || status.state === "not-available") {
          setIsUpdateModalOpen(false);
        }
      });

      // Trigger check
      if (!resumingAfterGame) window.electronAPI.checkForUpdates();

      // Listen for initial theme cache sync
      const unsubThemeSync = window.electronAPI.onThemeSynced(() => {
        logger.log("[App] Theme cache synced. Refreshing UI.");
        setThemeVersion((prev) => prev + 1);
      });

      return () => {
        unsubscribe();
        unsubThemeSync();
      };
    }
  }, []);

  const handleUpdateClick = () => {
    window.electronAPI.downloadUpdate();
    // Modal stays open to show progress
  };

  const handleInstallClick = (isSilent = true) => {
    window.electronAPI.installUpdate(isSilent);
  };

  const handleUpdateDismiss = () => {
    setIsUpdateModalOpen(false);
  };

  const closeSettings = () => {
    setIsSettingsOpen(false);
    setSettingsFocusId(undefined);
  };

  const openSettingsWithFocus = (configId: string) => {
    setSettingsFocusId(configId);
    setIsSettingsOpen(true);
  };

  // Effect: Handle Generic Status Message & Timers
  useEffect(() => {
    const status = activeGameStatus.status;
    const prevStatus = prevStatusRef.current;

    // Ignore initial mount idle state (don't show "Game Exited" on boot)
    if (status === "idle" && prevStatus === "idle") {
      return;
    }

    // Also ignore transition from "uninstalled" to "idle" (re-install or config switch)
    // BUT we must CLEAR the sticky "uninstalled" message!
    if (
      status === "idle" &&
      (prevStatus === "uninstalled" || prevStatus === "install_check_blocked")
    ) {
      setTimeout(() => setActiveMessage(""), 0);
      prevStatusRef.current = status;
      return;
    }

    prevStatusRef.current = status;

    const config = STATUS_MESSAGES[status];
    if (!config) return;

    let messageText = config.message;

    // Special Case: Error Code Overrides
    if (status === "error" && activeGameStatus.errorCode) {
      messageText = `오류: ${activeGameStatus.errorCode}`;
    }

    // Set Message (Async to avoid synchronous setState warning)
    setTimeout(() => setActiveMessage(messageText), 0);

    // clear previous timers handled by useEffect cleanup

    // If timeout is defined and positive, set auto-clear
    if (config.timeout > 0) {
      const timer = setTimeout(() => {
        setActiveMessage("");
      }, config.timeout);
      return () => clearTimeout(timer);
    }
  }, [activeGameStatus.status, activeGameStatus.errorCode]);

  // Compute Active Status Message (Context Aware)
  const activeStatusMessage = useMemo(() => {
    // Only show status if it matches the currently selected Game & Service context
    if (
      activeGameStatus.gameId === config.activeGame &&
      activeGameStatus.serviceId === config.serviceChannel
    ) {
      return activeMessage;
    }
  }, [
    activeGameStatus.gameId,
    activeGameStatus.serviceId,
    config.activeGame,
    config.serviceChannel,
    activeMessage,
  ]);

  const shouldShowGamePathManualPrompt = useMemo(() => {
    if (
      activeGameStatus.gameId !== config.activeGame ||
      activeGameStatus.serviceId !== config.serviceChannel
    ) {
      return false;
    }

    return (
      activeGameStatus.status === "uninstalled" ||
      activeGameStatus.status === "install_check_blocked"
    );
  }, [
    activeGameStatus.gameId,
    activeGameStatus.serviceId,
    activeGameStatus.status,
    config.activeGame,
    config.serviceChannel,
  ]);

  // Missing or blocked installations still need the button for path selection.
  const isButtonDisabled = !configError && (
    controlsLocked ||
    statusPending ||
    (activeGameStatus.gameId === config.activeGame &&
      activeGameStatus.serviceId === config.serviceChannel &&
      (preparingGame || activeGameStatus.status === "running" ||
        (config.serviceChannel === "Kakao Games" && activeGameStatus.status === "stopping"))));

  // Whether the install needs patching: local last-seen version differs from remote latest.
  // Only meaningful when game is installed and we have both versions.
  const isUpdateNeeded = useMemo(() => {
    if (
      activeGameStatus.status === "uninstalled" ||
      activeGameStatus.status === "install_check_blocked"
    ) {
      return false;
    }
    const key = `${config.activeGame}_${config.serviceChannel}`;
    const localVersion = config.knownGameVersions?.[key]?.version;
    const remoteVersion = remoteVersions?.[config.activeGame]?.version;
    if (!localVersion || !remoteVersion) return false;
    if (localVersion === "unknown" || remoteVersion === "unknown") return false;
    return VersionService.compareVersions(remoteVersion, localVersion) > 0;
  }, [
    activeGameStatus.status,
    config.activeGame,
    config.serviceChannel,
    config.knownGameVersions,
    remoteVersions,
  ]);

  const gameStartButtonLabel = useMemo(
    () => statusPending ? "상태 확인 중…" : !hasStatus ? "상태 다시 확인"
      : getGameStartButtonLabel(activeGameStatus.status, isUpdateNeeded),
    [activeGameStatus.status, isUpdateNeeded, statusPending, hasStatus],
  );

  useEffect(() => {
    if (window.electronAPI) {
      // A pushed setting may already be newer than the initial IPC snapshot.
      let active = true;
      let changes: Record<string, unknown> | null = {};
      window.electronAPI.getConfig().then((rawConfig: unknown) => {
        if (!active) return;
        if (!rawConfig || typeof rawConfig !== "object") {
          throw new Error("저장된 설정을 확인할 수 없습니다.");
        }
        const loadedConfig = { ...(rawConfig as AppConfig), ...changes };
        changes = null;
        setConfigState(loadedConfig);
        setIsConfigLoaded(true);

        // [Flicker Fix] Use cached background path immediately if available to avoid default assets flicker.
        const cachedPath =
          loadedConfig.themeCache?.[loadedConfig.activeGame]?.assetPath;
        const initialBg =
          cachedPath || (loadedConfig.activeGame === "POE2" ? bgPoe2 : bgPoe);
        setBgImage(initialBg);
      }).catch((error: unknown) => {
        changes = null;
        if (active) {
          setConfigError(
            `런처 설정을 불러오지 못했습니다. ${formatUnknownError(error)}`,
          );
        }
      });

      // 2. Listen for Changes (Reactive Observer)
      const unsubscribe = window.electronAPI.onConfigChange((key, value) => {
        if (changes) changes[key] = value;
        setConfigState((prev) => ({
          ...prev,
          [key]: value,
        }));
        if (key === CONFIG_KEYS.REMOTE_THEME_SETTINGS || key === CONFIG_KEYS.ACTIVE_GAME) {
          setThemeVersion((prev) => prev + 1);
        }
      });
      return () => {
        active = false;
        unsubscribe?.();
      };
    }
  }, [configAttempt]);

  // Effect 1: Theme Application (Single Source of Truth)
  // Re-applies CSS variables whenever the cache for the active game changes.
  useEffect(() => {
    if (!isConfigLoaded) return;

    const cached = config.themeCache[config.activeGame];
    if (cached) {
      applyThemeColors(cached);
    } else {
      applyThemeColors(DEFAULT_THEME_COLORS);
    }
  }, [activeTheme, isConfigLoaded, config.activeGame, config.themeCache]);

  // Effect 2a: Sync Theme Data from Main (Only on app start or settings change)
  useEffect(() => {
    let active = true;
    const syncThemes = async () => {
      if (!window.electronAPI || !isConfigLoaded) return;
      try {
        const [p1Theme, p2Theme] = await Promise.all([
          window.electronAPI.getActiveTheme("POE1"),
          window.electronAPI.getActiveTheme("POE2"),
        ]);
        if (!active) return;
        setPoe1Theme(p1Theme);
        setPoe2Theme(p2Theme);
        setIsThemesSynced(true);
        logger.log("[Theme] Theme definitions synced from main process.");
      } catch (err) {
        if (!active) return;
        document.getElementById("launcher-splash")?.remove();
        logger.error("[Theme] Failed to sync themes:", err);
      }
    };
    syncThemes();
    return () => { active = false; };
  }, [isConfigLoaded, themeVersion]);

  // The splash must never cover the retry button or block startup on a slow
  // theme provider. Keep cached artwork until a fresh response really arrives.
  useEffect(() => {
    const splash = document.getElementById("launcher-splash");
    if (!splash) return;
    if (configError) {
      splash.remove();
      return;
    }
    if (!isConfigLoaded) return;
    const delay = isThemesSynced ? 300 : 1500;
    const fade = setTimeout(() => splash.classList.add("fade-out"), delay);
    const remove = setTimeout(() => splash.remove(), delay + 1000);
    return () => {
      clearTimeout(fade);
      clearTimeout(remove);
    };
  }, [configError, isConfigLoaded, isThemesSynced]);

  // Effect 2c: Trigger Theme Revalidation Event
  // Only triggered when the actual background definition (path) changes.
  useEffect(() => {
    // [Fix] Wait for the initial theme sync to finish before triggering revalidation.
    // This prevents re-extracting from default assets while remote themes are still loading.
    if (!isConfigLoaded || !isThemesSynced) return;

    const poe1Bg = (poe1Theme && poe1Theme.assets?.background) || bgPoe;
    const poe2Bg = (poe2Theme && poe2Theme.assets?.background) || bgPoe2;

    const dispatchRevalidate = (game: "POE1" | "POE2", assetPath: string) => {
      window.dispatchEvent(
        new CustomEvent("REVALIDATE_THEME_COLORS", {
          detail: { game, assetPath },
        }),
      );
    };

    // Initial load: revalidate both to ensure cache is fresh
    if (isFirstMount.current) {
      dispatchRevalidate("POE1", poe1Bg);
      dispatchRevalidate("POE2", poe2Bg);
    }

    // Background change detection:
    // This effect runs whenever poe1Theme or poe2Theme changes (e.g. from Remote or Settings).
    if (config.activeGame === "POE1") {
      dispatchRevalidate("POE1", poe1Bg);
    } else {
      dispatchRevalidate("POE2", poe2Bg);
    }
  }, [isConfigLoaded, isThemesSynced, poe1Theme, poe2Theme, config.activeGame]);

  // [New] Refs to manage background transitions without double-flicker
  const pendingTargetRef = useRef<string | null>(null);
  const fadeTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Effect 3: Background Transition Visuals (Flicker-Free & Guaranteed Fade)
  useEffect(() => {
    // [Flicker Fix] If themes aren't synced yet, prefer the cached path to avoid resetting to default background.
    // This aligns targetBg with the actual colors stored in themeCache (Single Source of Truth).
    const cachedPath = config.themeCache?.[config.activeGame]?.assetPath;
    const targetBg = isThemesSynced
      ? (activeTheme && activeTheme.assets?.background) ||
        (config.activeGame === "POE1" ? bgPoe : bgPoe2)
      : cachedPath || (config.activeGame === "POE1" ? bgPoe : bgPoe2);

    // Initial mount: set immediately without animation (Deferred to avoid sync setState)
    if (isFirstMount.current) {
      isFirstMount.current = false;
      const timer = setTimeout(() => {
        setBgImage(targetBg);
        setBgOpacity(1);
      }, 0);
      return () => clearTimeout(timer);
    }

    // Update the intended final target
    pendingTargetRef.current = targetBg;

    // If a transition is ALREADY in progress, just stop here.
    // The current timer will pick up the latest target from pendingTargetRef when it fires.
    if (fadeTimerRef.current) return;

    // --- Start a new transition sequence ---
    // Use setTimeout to avoid synchronous setState inside effect
    const startTimer = setTimeout(() => {
      setBgOpacity(0);
    }, 0);

    fadeTimerRef.current = setTimeout(() => {
      // 1. Swap the image while it's dark (opacity 0)
      const finalTarget = pendingTargetRef.current || targetBg;
      setBgImage(finalTarget);

      // 2. [Reliability Fix] Small delay to ensure browser processed the image swap before fading in
      // This avoids the image appearing to 'snap' or skip the fade animation in some cases.
      setTimeout(() => {
        setBgOpacity(1);
        fadeTimerRef.current = null;
      }, 50);
    }, 400);

    return () => {
      clearTimeout(startTimer);
      // Note: We don't clear the main fadeTimerRef here (unless we want to restart on every update).
      // If we don't clear, we get a single smooth dark period even with rapid updates.
    };
  }, [
    isConfigLoaded,
    isThemesSynced,
    activeTheme,
    config.activeGame,
    config.themeCache,
  ]);

  const changeSelection = async <K extends "activeGame" | "serviceChannel">(
    key: K,
    value: AppConfig[K],
  ) => {
    if (isLocked() || !window.electronAPI || config[key] === value) return;
    selectionPending.current = true;
    setSelectionBusy(true);
    setGraphicsError("");
    try {
      await window.electronAPI.setConfig(key, value);
      setConfigState((prev) =>
        prev[key] === value ? prev : { ...prev, [key]: value },
      );
    } catch (error) {
      // A click or fling can already have animated to the rejected selection.
      if (key === "activeGame") resetSelector((revision) => revision + 1);
      setGraphicsError(`게임 또는 서비스 변경 실패. ${formatUnknownError(error)}`);
    } finally {
      selectionPending.current = false;
      setSelectionBusy(false);
    }
  };

  const handleGameChange = (game: AppConfig["activeGame"]) =>
    changeSelection("activeGame", game);

  const handleChannelChange = (channel: AppConfig["serviceChannel"]) =>
    changeSelection("serviceChannel", channel);

  const refreshPathStatus = useCallback((gameId: string, serviceId: string) => {
    if (!changingPath.current) return;
    // A saved, cleared or rechecked path invalidates the old Start/Install action.
    // Reuse the selection check so closing the dialog cannot bypass it.
    if (statusKey === `${gameId}_${serviceId}`) {
      setStatusAttempt((attempt) => attempt + 1);
    } else {
      void syncGameState(gameId, serviceId);
    }
  }, [statusKey, syncGameState]);

  const openGamePathModal = useCallback(
    async (
      mode: GamePathModalMode,
      serviceId: AppConfig["serviceChannel"],
      gameId: AppConfig["activeGame"],
      options?: { highlightManual?: boolean; recheck?: boolean },
    ) => {
      if (changingPath.current || repairPending.current ||
          selectionPending.current || graphicsPending.current) return;
      if (!window.electronAPI) {
        logger.warn("Electron API not available");
        return;
      }

      const request: GamePathModalState = {
        mode,
        serviceId,
        gameId,
        diagnostics: null,
        busy: true,
        recheck: options?.recheck,
        highlightManual: options?.highlightManual ?? false,
      };
      // Lock before React paints the new selection. A controller and a tap
      // can otherwise start setup for the game that was just deselected.
      changingPath.current = true;
      setGamePathModalState(request);

      // Only the current selection may finish loading, even after A → B → A.
      try {
        const diagnostics = await selectedPathDiagnostics(serviceId, gameId, options?.recheck);
        if (options?.recheck) refreshPathStatus(gameId, serviceId);
        setGamePathModalState((current) =>
          current === request ? { ...request, diagnostics, busy: false } : current,
        );
      } catch (error) {
        setGamePathModalState((current) =>
          current === request
            ? {
                ...request,
                busy: false,
                errorMessage: `게임 경로를 확인하지 못했습니다. ${formatUnknownError(error)}`,
              }
            : current,
        );
      } finally {
        changingPath.current = false;
      }
    },
    [refreshPathStatus],
  );

  const handleGamePathContextChange = useCallback(
    (serviceId: AppConfig["serviceChannel"], gameId: AppConfig["activeGame"]) => {
      if (!gamePathModalState || gamePathModalState.busy) return;
      if (gamePathModalState.serviceId === serviceId && gamePathModalState.gameId === gameId) return;
      // Keep the install flow across game/channel changes. A conflict belongs
      // only to the previous selection and must not carry over.
      void openGamePathModal(
        gamePathModalState.mode === "missing" ? "missing" : "diagnostic",
        serviceId,
        gameId,
      );
    },
    [gamePathModalState, openGamePathModal],
  );

  const handleGamePathModalClose = useCallback(() => {
    if (changingPath.current) return;
    setGamePathModalState(null);
    if (!gamePathModalState) return;
    const key = `${gamePathModalState.gameId}_${gamePathModalState.serviceId}`;
    setSetupStates((states) =>
      states[key] && states[key] !== "running" ? { ...states, [key]: undefined } : states);
  }, [gamePathModalState]);

  // The installer outlives the install request. Show its rechecked result,
  // but never replace a dialog the user has opened for another game.
  useEffect(() => window.electronAPI?.onGameSetupExit?.((result) => {
    const { serviceId, gameId, state, exitCode } = result;
    setSetupStates((states) => ({ ...states, [`${gameId}_${serviceId}`]: result }));
    if (gamePathModalState
      ? gamePathModalState.serviceId === serviceId && gamePathModalState.gameId === gameId
      : state !== "installed" || exitCode !== 0)
      void openGamePathModal(gamePathModalState?.mode ?? "missing", serviceId, gameId);
  }), [gamePathModalState, openGamePathModal]);

  // Touch and controller actions can arrive before React renders disabled
  // buttons. All mutations in this dialog share a single in-flight guard.
  const runPathChange = async (action: () => Promise<void>) => {
    if (!gamePathModalState || gamePathModalState.busy || changingPath.current ||
        graphicsPending.current || selectionPending.current || repairPending.current) return;
    changingPath.current = true;
    try {
      if (gamePathModalState.installError || gamePathModalState.removalMessage) {
        setGamePathModalState((current) =>
          current === gamePathModalState
            ? { ...current, installError: undefined, removalMessage: undefined }
            : current,
        );
      }
      await action();
    } finally {
      changingPath.current = false;
    }
  };

  const handleUseGamePath = useCallback(
    async (source: GamePathSource) => {
      if (!window.electronAPI || !gamePathModalState?.diagnostics) return;

      const { serviceId, gameId, diagnostics } = gamePathModalState;
      const installPath = diagnostics[source].path;
      if (!installPath) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                errorMessage: "저장할 경로가 없습니다.",
              }
            : current,
        );
        return;
      }

      if (
        source === "config" &&
        diagnostics.hasPathConflict &&
        diagnostics.registry.path
      ) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                showRegistrySyncConfirm: true,
                showRegistryClearConfirm: false,
                errorMessage: undefined,
              }
            : current,
        );
        return;
      }

      setGamePathModalState((current) =>
        current ? { ...current, busy: true, errorMessage: undefined } : current,
      );

      try {
        const result = await window.electronAPI.setGameInstallPath(
          serviceId,
          gameId,
          installPath,
        );

        if (result.ok) {
          setGamePathModalState(null);
          refreshPathStatus(gameId, serviceId);
          return;
        }

        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                diagnostics: result.diagnostics || current.diagnostics,
                busy: false,
                errorMessage: getGamePathSaveErrorMessage(
                  result.verification,
                  result.error,
                ),
              }
            : current,
        );
      } catch (error) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                busy: false,
                errorMessage: `게임 경로를 저장하지 못했습니다. ${formatUnknownError(error)}`,
              }
            : current,
        );
      }
    },
    [gamePathModalState, refreshPathStatus],
  );

  const handleManualGamePathSelect = useCallback(async () => {
    if (!window.electronAPI || !gamePathModalState) return;

    const { serviceId, gameId } = gamePathModalState;
    setGamePathModalState((current) =>
      current ? { ...current, busy: true, errorMessage: undefined } : current,
    );

    try {
      const result = await window.electronAPI.pickGameInstallPath(
        serviceId,
        gameId,
      );

      if (result.ok) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                mode: current.mode === "missing" ? "missing" : "diagnostic",
                diagnostics: result.diagnostics,
                busy: false,
                errorMessage: undefined,
                highlightManual: false,
                showRegistrySyncConfirm: false,
                showRegistryClearConfirm: false,
                manualSaveToastId: Date.now(),
              }
            : current,
        );

        refreshPathStatus(gameId, serviceId);
        return;
      }

      setGamePathModalState((current) =>
        current
          ? {
              ...current,
              diagnostics: result.diagnostics || current.diagnostics,
              busy: false,
              errorMessage: result.canceled
                ? undefined
                : getGamePathSaveErrorMessage(
                    result.verification,
                    result.error,
                  ),
            }
          : current,
      );
    } catch (error) {
      setGamePathModalState((current) =>
        current
          ? {
              ...current,
              busy: false,
              errorMessage: `수동 경로를 저장하지 못했습니다. ${formatUnknownError(error)}`,
            }
          : current,
      );
    }
  }, [gamePathModalState, refreshPathStatus]);

  const handleGamePathConflictConfirmClose = useCallback(() => {
    setGamePathModalState((current) =>
      current ? { ...current, showRegistrySyncConfirm: false } : current,
    );
  }, []);

  const handleGamePathRegistryClearConfirmClose = useCallback(() => {
    setGamePathModalState((current) =>
      current ? { ...current, showRegistryClearConfirm: false } : current,
    );
  }, []);

  const handleClearGamePath = useCallback(
    async (source: GamePathSource, confirmed = false) => {
      if (!window.electronAPI || !gamePathModalState?.diagnostics) return;
      const path = gamePathModalState.diagnostics[source];
      if (path.recoveryPending || path.recoveryCheckFailed) return;

      if (source === "registry" && !confirmed) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                showRegistryClearConfirm: true,
                showRegistrySyncConfirm: false,
                errorMessage: undefined,
              }
            : current,
        );
        return;
      }

      const { serviceId, gameId } = gamePathModalState;
      setGamePathModalState((current) =>
        current
          ? {
              ...current,
              busy: true,
              errorMessage: undefined,
              showRegistryClearConfirm: false,
            }
          : current,
      );

      try {
        const result = await window.electronAPI.clearGameInstallPath(
          serviceId,
          gameId,
          source,
        );

        if (result.ok) {
          setGamePathModalState((current) =>
            current
              ? {
                  ...current,
                  mode: current.mode === "missing" ? "missing" : "diagnostic",
                  diagnostics: result.diagnostics,
                  busy: false,
                  errorMessage: undefined,
                  showRegistrySyncConfirm: false,
                  showRegistryClearConfirm: false,
                }
              : current,
          );
          refreshPathStatus(gameId, serviceId);
          return;
        }

        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                diagnostics: result.diagnostics || current.diagnostics,
                busy: false,
                errorMessage:
                  result.error ||
                  (source === "registry"
                    ? "레지스트리 설치 경로를 삭제하지 못했습니다."
                    : "저장된 게임 경로를 삭제하지 못했습니다."),
              }
            : current,
        );
      } catch (error) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                busy: false,
                errorMessage: `게임 경로를 삭제하지 못했습니다. ${formatUnknownError(error)}`,
              }
            : current,
        );
      }
    },
    [gamePathModalState, refreshPathStatus],
  );

  const handleResolveGamePathConflict = useCallback(
    async (action: "launcher-config-only" | "sync-registry") => {
      if (!window.electronAPI || !gamePathModalState) return;

      const { serviceId, gameId } = gamePathModalState;
      setGamePathModalState((current) =>
        current
          ? {
              ...current,
              busy: true,
              errorMessage: undefined,
              showRegistrySyncConfirm: false,
              showRegistryClearConfirm: false,
            }
          : current,
      );

      try {
        const result = await window.electronAPI.resolveGameInstallPathConflict(
          serviceId,
          gameId,
          action,
        );

        if (result.ok) {
          setGamePathModalState(null);
          refreshPathStatus(gameId, serviceId);
          return;
        }

        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                diagnostics: result.diagnostics || current.diagnostics,
                busy: false,
                errorMessage:
                  result.verification === "valid" &&
                  result.action === "sync-registry"
                    ? "레지스트리 설치 경로를 업데이트하지 못했습니다."
                    : result.verification === "valid" &&
                        result.action === "launcher-config-only"
                      ? "경로 충돌 확인 상태를 저장하지 못했습니다."
                      : getGamePathSaveErrorMessage(
                          result.verification,
                          result.error,
                        ),
              }
            : current,
        );
      } catch (error) {
        setGamePathModalState((current) =>
          current
            ? {
                ...current,
                busy: false,
                errorMessage: `게임 경로 충돌을 처리하지 못했습니다. ${formatUnknownError(error)}`,
              }
            : current,
        );
      }
    },
    [gamePathModalState, refreshPathStatus],
  );

  const previewGameRemoval = async () => {
    if (gamePathModalState?.mode !== "diagnostic" || !gamePathModalState.diagnostics) return;
    const { serviceId, gameId } = gamePathModalState;
    const request = {
      ...gamePathModalState,
      busy: true,
      checkingRemoval: true,
      manualSaveToastId: undefined,
      removalMessage: undefined,
      errorMessage: undefined,
    };
    setGamePathModalState(request);
    let preview: GameRemovalPreview;
    try {
      preview = await window.electronAPI.previewGameRemoval(serviceId, gameId);
    } catch {
      preview = { ok: false, error: "삭제할 게임 파일을 확인하지 못했습니다." };
    }
    if (!changingPath.current) return;
    const ready = { ...request, busy: false, checkingRemoval: false };
    if (preview?.ok && preview.token && preview.path && preview.fileCount > 0 &&
        Number.isFinite(preview.sizeBytes) && preview.sizeBytes >= 0) {
      setGamePathModalState((current) =>
        current === request ? { ...ready, removalPreview: preview } : current,
      );
      return;
    }

    // The executable may have moved since the dialog opened. Keep the
    // original failure visible, but never reuse a stale verified path.
    refreshPathStatus(gameId, serviceId);
    const diagnostics = await selectedPathDiagnostics(serviceId, gameId).catch(() => null);
    setGamePathModalState((current) => current === request ? {
      ...ready,
      diagnostics,
      errorMessage: (!preview?.ok && preview?.error) || "삭제할 게임 파일을 확인하지 못했습니다.",
    } : current);
  };

  const confirmGameRemoval = async () => {
    if (!gamePathModalState?.removalPreview) return;
    const { serviceId, gameId, removalPreview } = gamePathModalState;
    const request = { ...gamePathModalState, busy: true };
    setGamePathModalState(request);
    let result: GameRemovalResult;
    try {
      result = await window.electronAPI.removeGame(serviceId, gameId, removalPreview.token);
    } catch {
      result = { ok: false, error: "게임 삭제 결과를 확인하지 못했습니다." };
    }
    if (!changingPath.current) return;

    // Even a failed removal may have changed files. Discard the token and
    // recheck the selected installation without replacing newer settings.
    refreshPathStatus(gameId, serviceId);
    const [paths, settings] = await Promise.allSettled([
      selectedPathDiagnostics(serviceId, gameId),
      window.electronAPI.getConfig(),
    ]);
    const updated = settings.status === "fulfilled" ? settings.value as AppConfig : null;
    if (updated?.gameInstallPaths) {
      setConfigState((previous) => ({
        ...previous,
        gameInstallPaths: previous.gameInstallPaths === config.gameInstallPaths
          ? updated.gameInstallPaths : previous.gameInstallPaths,
        patchReservations: previous.patchReservations === config.patchReservations
          ? updated.patchReservations ?? previous.patchReservations : previous.patchReservations,
        gameInstallPathConflictResolutions:
          previous.gameInstallPathConflictResolutions === config.gameInstallPathConflictResolutions
            ? updated.gameInstallPathConflictResolutions : previous.gameInstallPathConflictResolutions,
      }));
    }
    const diagnostics = paths.status === "fulfilled" ? paths.value : null;
    const warning = result?.ok ? result.warning : result?.error || "게임 삭제 결과를 확인하지 못했습니다.";
    const anotherInstall = diagnostics?.config.verification === "valid" ||
      diagnostics?.registry.verification === "valid";
    const errorMessage = [
      warning,
      !diagnostics && "설치 경로를 다시 확인해 주세요.",
      !updated?.gameInstallPaths && "런처 설정을 다시 불러오지 못했습니다.",
    ].filter(Boolean).join(" ");
    setGamePathModalState((current) => current === request ? {
      ...request,
      busy: false,
      diagnostics,
      removalPreview: undefined,
      removalMessage: result?.ok
        ? `${serviceId} · ${gameId} 게임 파일을 삭제했습니다.` +
          (result.folderKept ? " 설치 폴더와 삭제 대상 외의 파일은 남겨 두었습니다." : "") +
          (anotherInstall ? " 실행 가능한 설치 경로가 다시 감지됐습니다. 경로를 확인해 주세요." : "")
        : undefined,
      errorMessage: errorMessage || undefined,
    } : current);
  };

  const handleGamePathInstall = useCallback(async () => {
    if (!gamePathModalState?.diagnostics) return;
    const { serviceId, gameId, diagnostics } = gamePathModalState;
    if (needsPathRecheck(diagnostics)) return;
    if (serviceId === "GGG") {
      // GGG has a dedicated, explicitly labelled browser action.
      try {
        window.open(GGG_DOWNLOAD_URLS[gameId], "_blank");
        setGamePathModalState(null);
      } catch {
        setGamePathModalState({
          ...gamePathModalState,
          errorMessage: "공식 다운로드 페이지를 열지 못했습니다. 다시 시도해 주세요.",
        });
      }
      return;
    }

    // Keep the selected game visible while the official installer downloads.
    const request = {
      ...gamePathModalState,
      busy: true,
      installing: true,
      installError: undefined,
      errorMessage: undefined,
    };
    setGamePathModalState(request);
    const setupKey = `${gameId}_${serviceId}`;
    setSetupStates((states) => ({ ...states, [setupKey]: undefined }));
    // A setup can finish while this dialog or the folder picker is open.
    // Recheck on each explicit install request, even after canceling a picker.
    try {
      const latest = await selectedPathDiagnostics(serviceId, gameId);
      if (!changingPath.current) return;
      if (needsPathRecheck(latest) ||
          latest.config.verification === "valid" || latest.registry.verification === "valid") {
        setGamePathModalState((current) => current === request
          ? { ...request, busy: false, installing: false, diagnostics: latest }
          : current);
        refreshPathStatus(gameId, serviceId);
        return;
      }
    } catch {
      setGamePathModalState((current) => current === request
        ? {
            ...request, busy: false, installing: false,
            installError: "기존 설치 경로를 확인하지 못했습니다. 저장 장치 연결을 확인한 뒤 다시 시도해 주세요.",
          }
        : current);
      return;
    }
    let installError: string | undefined;
    try {
      const result = await window.electronAPI?.runGameSetupInstaller?.(serviceId, gameId);
      if (result?.ok !== true) {
        installError = result?.error?.trim() || (result?.busy
          ? "게임 설치가 이미 진행 중입니다. 설치가 끝난 뒤 다시 시도해 주세요."
          : "설치 요청에 대한 응답을 받지 못했습니다. 반복되면 런처를 다시 실행해 주세요.");
      }
    } catch {
      // A rejected IPC call may include a local path or a full URL.
      installError = "런처에 설치 요청을 전달하지 못했습니다. 반복되면 런처를 다시 실행해 주세요.";
    }
    // A spawned installer is not a finished installation. Its exit result can
    // even arrive before this reply, so do not overwrite it.
    if (!installError)
      setSetupStates((states) => states[setupKey] ? states : { ...states, [setupKey]: "running" });
    setGamePathModalState((current) => current === request
      ? { ...request, busy: false, installing: false, installError }
      : current);
  }, [gamePathModalState, refreshPathStatus]);

  useEffect(() => {
    const handleOpenGamePathModal = () => {
      void openGamePathModal(
        "diagnostic",
        config.serviceChannel,
        config.activeGame,
      );
    };

    window.addEventListener(
      "open-game-path-diagnostic-modal",
      handleOpenGamePathModal,
    );

    return () => {
      window.removeEventListener(
        "open-game-path-diagnostic-modal",
        handleOpenGamePathModal,
      );
    };
  }, [config.activeGame, config.serviceChannel, openGamePathModal]);

  const handleGameStart = () => {
    if (configError) {
      setConfigError("");
      setConfigAttempt((attempt) => attempt + 1);
      return;
    }
    if (isButtonDisabled || isLocked()) return;
    if (!hasStatus) {
      setStatusAttempt((attempt) => attempt + 1);
      return;
    }
    if (!window.electronAPI) {
      logger.warn("Electron API not available");
      return;
    }

    if (activeGameStatus.status === "uninstalled") {
      void openGamePathModal(
        "missing",
        config.serviceChannel,
        config.activeGame,
      );
      return;
    }

    if (activeGameStatus.status === "install_check_blocked") {
      void openGamePathModal(
        "missing",
        config.serviceChannel,
        config.activeGame,
        { recheck: true },
      );
      return;
    }

    setGraphicsError("");
    startRequest.current = activeGameStatus;
    setRequestedFrom(activeGameStatus);
    try {
      window.electronAPI.triggerGameStart({
        gameId: config.activeGame,
        serviceId: config.serviceChannel,
      });
    } catch (error) {
      startRequest.current = null;
      setRequestedFrom(null);
      setGraphicsError(formatUnknownError(error));
      return;
    }
    logger.log(`Game Start Triggered via IPC (${config.activeGame})`);
  };

  // Developer Notices State
  const [devNotices, setDevNotices] = useState<NewsItem[]>([]);
  const [newsLastUpdatedAt, setNewsLastUpdatedAt] = useState<number | null>(
    null,
  );
  const [isNewsRefreshing, setIsNewsRefreshing] = useState(false);
  const [selectedNotice, setSelectedNotice] = useState<NewsItem | null>(null);

  const handleNoticeClick = useCallback((item: NewsItem) => {
    setSelectedNotice(item);
  }, []);

  const newsModePending = useRef(false);
  const [newsModeStatus, setNewsModeStatus] = useState<"idle" | "saving" | "error">("idle");
  const handleNewsOpenModeChange = async (mode: NewsOpenMode) => {
    if (!isConfigLoaded || newsModePending.current || mode === currentNewsOpenMode) return;
    newsModePending.current = true;
    setNewsModeStatus("saving");
    try {
      await window.electronAPI.setConfig(CONFIG_KEYS.NEWS_OPEN_MODE, mode);
      setConfigState((prev) => prev.newsOpenMode === mode ? prev : { ...prev, newsOpenMode: mode });
      setNewsModeStatus("idle");
    } catch {
      setNewsModeStatus("error");
    } finally {
      newsModePending.current = false;
    }
  };

  const loadDevNotices = useCallback(async (live = false) => {
    if (!window.electronAPI) return [];

    const read = live ? window.electronAPI.getNews : window.electronAPI.getNewsCache;
    return read(
      DEV_NOTICE_SOURCE.game,
      DEV_NOTICE_SOURCE.service,
      DEV_NOTICE_SOURCE.category,
    );
  }, []);

  const loadNewsLastUpdatedAt = useCallback(async () => {
    if (!window.electronAPI) return null;

    const timestamps = await Promise.all(
      NEWS_REFRESH_SOURCES.map((source) =>
        window.electronAPI.getNewsLastUpdatedAt(
          source.game,
          source.service,
          source.category,
        ).catch(() => null),
      ),
    );
    const validTimestamps = timestamps.filter(
      (timestamp): timestamp is number => typeof timestamp === "number",
    );

    return validTimestamps.length > 0 ? Math.max(...validTimestamps) : null;
  }, []);

  useEffect(() => {
    let isMounted = true;

    const load = async (live = false) => {
      const cached = await loadDevNotices(false).catch(() => null);
      const cachedLastUpdatedAt = await loadNewsLastUpdatedAt();
      if (!isMounted) return;
      if (cached) setDevNotices(cached);
      setNewsLastUpdatedAt(cachedLastUpdatedAt);

      if (live) {
        const latest = await loadDevNotices(true).catch(() => null);
        const latestLastUpdatedAt = await loadNewsLastUpdatedAt();
        if (!isMounted) return;
        if (latest) setDevNotices(latest);
        setNewsLastUpdatedAt(latestLastUpdatedAt);
      }
    };

    load(true);

    const unsubscribe = window.electronAPI?.onNewsUpdated(() => {
      load(false);
    });

    return () => {
      isMounted = false;
      unsubscribe?.();
    };
  }, [loadDevNotices, loadNewsLastUpdatedAt]);

  const handleManualNewsRefresh = useCallback(async () => {
    if (!window.electronAPI || isNewsRefreshing) return;

    setIsNewsRefreshing(true);
    try {
      await window.electronAPI.refreshAllNews();
      const latest = await loadDevNotices(false);
      const lastUpdatedAt = await loadNewsLastUpdatedAt();
      setDevNotices(latest);
      setNewsLastUpdatedAt(lastUpdatedAt);
    } catch (error) {
      logger.error("Failed to refresh news sections:", error);
    } finally {
      setIsNewsRefreshing(false);
    }
  }, [isNewsRefreshing, loadDevNotices, loadNewsLastUpdatedAt]);

  const handleDevRead = (id: string) => {
    window.electronAPI.markNewsAsRead(id);
    setDevNotices((prev) =>
      prev.map((item) => (item.id === id ? { ...item, isNew: false } : item)),
    );
  };

  const saveOnboarding = async (
    key: "showOnboarding" | "autoFixPatchError" | "autoGameStartAfterFix" | "backupPatchFiles",
    value: boolean,
  ) => {
    await window.electronAPI.setConfig(key, value);
    setConfigState((prev) =>
      prev[key] === value ? prev : { ...prev, [key]: value },
    );
  };

  const handleAddPatchReservation = useCallback(
    (res: Omit<AppConfig["patchReservations"][0], "id" | "createdAt">) => {
      const newRes = {
        ...res,
        id: Date.now().toString(),
        createdAt: new Date().toISOString(),
      };
      return window.electronAPI.triggerPatchReservation(newRes);
    },
    [],
  );

  const handleRemovePatchReservation = useCallback((id: string) => {
    return window.electronAPI.deletePatchReservation(id);
  }, []);

  const handleSilentPatchNotificationToggle = useCallback(
    (enabled: boolean) => {
      return window.electronAPI.setConfig(
        CONFIG_KEYS.SILENT_PATCH_NOTIFICATION,
        enabled,
      );
    },
    [],
  );

  const handleTerminateAfterPatchToggle = useCallback((enabled: boolean) => {
    return window.electronAPI.setConfig(CONFIG_KEYS.TERMINATE_AFTER_PATCH, enabled);
  }, []);

  // --- Auto Scaling Logic (Scale-to-Fit) ---
  const BASE_WIDTH = 1440;
  const BASE_HEIGHT = 960;
  const [scale, setScale] = useState(() => {
    // Initial calculation to prevent 1.0 -> actual_scale flicker
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    const widthRatio = windowWidth / BASE_WIDTH;
    const heightRatio = windowHeight / BASE_HEIGHT;
    return Math.min(widthRatio, heightRatio);
  });

  useEffect(() => {
    const updateScale = () => {
      const windowWidth = window.innerWidth;
      const windowHeight = window.innerHeight;

      // Calculate ratios for both dimensions
      const widthRatio = windowWidth / BASE_WIDTH;
      const heightRatio = windowHeight / BASE_HEIGHT;

      // Use the smaller ratio to ensure UI fits within the window
      const newScale = Math.min(widthRatio, heightRatio);
      setScale(newScale);

      // Sync CSS variable for modals and other floating elements
      document.documentElement.style.setProperty(
        "--app-scale",
        newScale.toString(),
      );
    };

    updateScale();
    window.addEventListener("resize", updateScale);
    return () => window.removeEventListener("resize", updateScale);
  }, []);

  useEffect(() => {
    if (!isSteamDeck || launcherVisible || activeGameStatus.status !== "running") {
      setReleaseVisuals(false);
      return;
    }
    const timer = window.setTimeout(() => setReleaseVisuals(true), 10000);
    return () => window.clearTimeout(timer);
  }, [isSteamDeck, launcherVisible, activeGameStatus.status]);

  return (
    <>
      {TEST_CRASH_MODE !== "NONE" && <TestCrashComponent />}
      {isConfigLoaded && config.showOnboarding && (
        <OnboardingModal config={config} onSave={saveOnboarding} />
      )}

      <MigrationModal
        isOpen={isMigrationModalOpen}
        onConfirm={handleMigrationConfirm}
        onCancel={handleMigrationCancel}
      />

      {isKakaoStarterUacModalOpen && <KakaoStarterUacModal
        onClose={() => setIsKakaoStarterUacModalOpen(false)}
        onConfirm={handleKakaoStarterUacConfirm}
        onDecline={handleKakaoStarterUacDecline}
      />}

      <KakaoStarterMigrationModal
        request={kakaoStarterMigrationRequest}
        onInstall={handleOpenKakaoStarterInstaller}
        onUninstallDaum={handleUninstallDaumGameStarter}
        onClose={handleCloseKakaoStarterMigration}
      />

      <KakaoMaintenanceModal
        info={kakaoMaintenanceInfo}
        onClose={() => setKakaoMaintenanceInfo(null)}
      />

      <FontMigrationModal
        isOpen={isFontMigrationOpen}
        onConfirm={handleFontMigrationConfirm}
        onCancel={() => setIsFontMigrationOpen(false)}
        isGameRunning={isFontMigrationBlockedByRunningGame}
      />

      {isChangelogOpen && (
        <ChangelogModal
          key={changelogs === null ? "manual" : "automatic"}
          changelogs={changelogs}
          oldVersion={versionRange.old}
          newVersion={versionRange.new}
          onClose={() => setIsChangelogOpen(false)}
        />
      )}

      <UpdateModal
        isOpen={isUpdateModalOpen}
        portable={isSteamDeck}
        version={
          (updateState.state === "available" ||
            updateState.state === "downloaded" ||
            updateState.state === "downloading") &&
          "version" in updateState
            ? updateState.version || ""
            : ""
        }
        status={updateState}
        onUpdate={handleUpdateClick}
        onInstall={handleInstallClick}
        onClose={handleUpdateDismiss}
      />

      <GamePathDiagnosticModal
        isOpen={gamePathModalState !== null}
        mode={gamePathModalState?.mode ?? "missing"}
        serviceId={gamePathModalState?.serviceId ?? config.serviceChannel}
        gameId={gamePathModalState?.gameId ?? config.activeGame}
        diagnostics={gamePathModalState?.diagnostics ?? null}
        busy={gamePathModalState?.busy ?? false}
        installing={gamePathModalState?.installing}
        installError={gamePathModalState?.installError}
        setup={gamePathModalState
          ? setupStates[`${gamePathModalState.gameId}_${gamePathModalState.serviceId}`]
          : undefined}
        checkingRemoval={gamePathModalState?.checkingRemoval}
        removalPreview={gamePathModalState?.removalPreview}
        removalMessage={gamePathModalState?.removalMessage}
        onPreviewRemoval={() => void runPathChange(previewGameRemoval)}
        onConfirmRemoval={() => void runPathChange(confirmGameRemoval)}
        onCancelRemoval={() => void runPathChange(async () => {
          setGamePathModalState((current) => current?.removalPreview
            ? { ...current, removalPreview: undefined }
            : current);
        })}
        errorMessage={gamePathModalState?.errorMessage}
        highlightManual={gamePathModalState?.highlightManual ?? false}
        showRegistrySyncConfirm={
          gamePathModalState?.showRegistrySyncConfirm ?? false
        }
        showRegistryClearConfirm={
          gamePathModalState?.showRegistryClearConfirm ?? false
        }
        manualSaveToastId={gamePathModalState?.manualSaveToastId}
        onRetry={() => {
          if (gamePathModalState) void openGamePathModal(
            gamePathModalState.mode, gamePathModalState.serviceId, gamePathModalState.gameId,
            {
              highlightManual: gamePathModalState.highlightManual,
              recheck: gamePathModalState.recheck ||
                (!!gamePathModalState.diagnostics && needsPathRecheck(gamePathModalState.diagnostics)),
            },
          );
        }}
        onClose={handleGamePathModalClose}
        onContextChange={handleGamePathContextChange}
        onUsePath={(source) => void runPathChange(() => handleUseGamePath(source))}
        onClearPath={(source) => void runPathChange(() => handleClearGamePath(source))}
        onManualSelect={() => void runPathChange(handleManualGamePathSelect)}
        onRegistrySyncConfirmClose={handleGamePathConflictConfirmClose}
        onRegistryClearConfirmClose={handleGamePathRegistryClearConfirmClose}
        onKeepLauncherConfig={() =>
          void runPathChange(() => handleResolveGamePathConflict("launcher-config-only"))
        }
        onSyncRegistry={() =>
          void runPathChange(() => handleResolveGamePathConflict("sync-registry"))
        }
        onConfirmClearRegistry={() =>
          void runPathChange(() => handleClearGamePath("registry", true))
        }
        onInstall={
          gamePathModalState?.mode === "missing"
            ? () => void runPathChange(handleGamePathInstall)
            : undefined
        }
      />

      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={closeSettings}
        initialSettingId={settingsFocusId}
        frameGeneration={{
          busy: controlsLocked,
          mode: config.frameGenerationMode,
          change: (mode) => changeGraphics("frameGenerationMode", mode),
        }}
      />

      <PatchFixModal
        isOpen={patchModalState.isOpen}
        mode={patchModalState.mode}
        gameId={patchModalState.gameId}
        serviceId={patchModalState.serviceId}
        progress={patchModalState.progress}
        autoStart={patchModalState.autoStart}
        onConfirm={handlePatchConfirm}
        onCancel={handlePatchCancel}
        onClose={handlePatchClose}
      />

      {/* Modal: Patch Reservation */}
      {isPatchReservationOpen && <PatchReservationModal
        isOpen
        reservations={config.patchReservations}
        activeGame={config.activeGame}
        activeService={config.serviceChannel}
        silentNotification={config.silentPatchNotification}
        terminateAfterPatch={config.terminateAfterPatch}
        onSilentToggle={handleSilentPatchNotificationToggle}
        onTerminateAfterPatchToggle={handleTerminateAfterPatchToggle}
        onAdd={handleAddPatchReservation}
        onDelete={handleRemovePatchReservation}
        onClose={() => setIsPatchReservationOpen(false)}
        onNavigateToSetting={openSettingsWithFocus}
        launcherConfig={{
          autoLaunch: config.autoLaunch,
          closeAction: config.closeAction,
          autoFixPatchError: config.autoFixPatchError,
          skipDaumGameStarterUac: config.skipDaumGameStarterUac,
          serviceChannel: config.serviceChannel,
        }}
      />}

      <FontManagerModal
        isVisible={isFontModalOpen}
        onClose={() => setIsFontModalOpen(false)}
        gameId={config.activeGame}
        onOpenCatalog={() => setIsFontCatalogOpen(true)}
      />

      <FontCatalogModal
        isVisible={isFontCatalogOpen}
        onClose={() => setIsFontCatalogOpen(false)}
        onFontInstalled={() => {
          // 폰트 설치 시 UI 갱신 유도
        }}
      />

      <NoticeModal
        item={selectedNotice}
        onClose={() => setSelectedNotice(null)}
      />

      {isForcedRepairOpen && repairVersionInfo && (
        <ForcedRepairModal
          key={`${config.activeGame}-${repairVersionInfo.version}`}
          isOpen={isForcedRepairOpen}
          busy={requestingRepair}
          gameId={config.activeGame}
          serviceId={config.serviceChannel}
          versionInfo={repairVersionInfo}
          remoteVersion={remoteVersions?.[config.activeGame]?.version}
          onCancel={() => setIsForcedRepairOpen(false)}
          onConfirm={handleForcedRepairConfirm}
        />
      )}

      {/* Drop decorations and news while hidden. Keep the App and dialogs mounted. */}
      {(launcherVisible || !releaseVisuals) && <div
        className="app-scaler"
        style={{
          transform: `scale(${scale})`,
          width: `${BASE_WIDTH}px`,
          height: `${BASE_HEIGHT}px`,
          transformOrigin: "center center",
          display: "flex",
          flexDirection: "column",
          position: "relative",
          zIndex: 10,
          flexShrink: 0,
          backgroundColor: "#000",
        }}
      >
        {/* Background Layer (Now inside Scaler to create Letterbox effect) */}

        <div
          id="app-background"
          style={{
            backgroundImage: `linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5)), url('${bgImage}')`,
            opacity: bgOpacity,
            transition: "opacity 0.4s ease-in-out",
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            backgroundSize: "cover",
            backgroundPosition: "center top",
            zIndex: 0,
          }}
        />
        {/* 1. Top Title Bar (Outside Frame, High Z-Index) */}
        <TitleBar
          title={appTitle}
          updateFailed={updateState.state === "error"}
          showUpdateIcon={
            updateState.state === "available" ||
            updateState.state === "downloading" ||
            updateState.state === "downloaded" ||
            (updateState.state === "error" && !updateState.isSilent)
          }
          onUpdateClick={() => setIsUpdateModalOpen(true)}
          devMode={config.dev_mode}
          debugConsole={config.debug_console}
        />

        {/* 2. Main Content Frame */}
        <div
          className="app-main-content"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            position: "relative",
            zIndex: 10,
            minHeight: 0 /* Force flex constraints */,
            overflow: "hidden" /* Clip any runaway contents */,
            paddingTop:
              "32px" /* Ensure content starts below absolute TitleBar */,
          }}
        >
          {/* Gothic Top Frame Decorations (Now Inside Main Content) */}
          {launcherVisible && <div
            className={`frame-decoration top-center ${
              isTopCenterTitlebarHovered ? "titlebar-hover" : ""
            }`}
          >
            {/* Blue Fire Overlay (Localized Ripple) */}
            <div className="top-center-blue" />
            {/* Interactive Hit Zone for Blue Fire (Top Central Demon) */}
            <div className="top-center-trigger" />
          </div>}
          <div className="frame-decoration top-left"></div>
          <div className="frame-decoration top-right"></div>

          <div className="app-layout">
            {/* === Left Panel: Controls (400px width) === */}
            <div className="left-panel">
              {/* Section A: Game Selector (Top) */}
              <div style={{ marginTop: "10px" }}>
                <GameSelector
                  key={selectorRevision}
                  activeGame={config.activeGame}
                  disabled={controlsLocked}
                  onGameChange={handleGameChange}
                  poe1Theme={poe1Theme}
                  poe2Theme={poe2Theme}
                />
              </div>

              {/* Section B: Menu Area (Middle) - Flex Grow */}
              <div
                className="middle-menu-area"
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "flex-start" /* Top align */,
                  alignItems: "flex-start" /* Left align */,
                  paddingTop: "40px" /* Some top spacing */,
                  paddingLeft: "20px" /* Small padding for left alignment */,
                  paddingRight: "20px" /* Symmetric padding */,
                }}
              >
                <SupportLinks
                  config={isConfigLoaded ? config : undefined}
                  repairDisabled={controlsLocked}
                  remoteVersions={remoteVersions}
                  onForcedRepairRequest={handleForcedRepairRequest}
                  onPatchReservationRequest={() =>
                    setIsPatchReservationOpen(true)
                  }
                  onFontManagerSettingsRequest={() =>
                    openSettingsWithFocus("openFontManagerBtn")
                  }
                />
              </div>

              {/* Section C: Game Start & Company Logos (Bottom) */}
              <div className="bottom-controls">
                <div style={{ width: "340px", marginBottom: "4px" }}>
                  <ServiceChannelSelector
                    channel={config.serviceChannel}
                    disabled={controlsLocked}
                    onChannelChange={handleChannelChange}
                    onSettingsClick={() => setIsSettingsOpen(true)}
                  />
                </div>

                {/* Official Links (Homepage/Trade) */}
                <OfficialLinkButtons
                  activeGame={config.activeGame}
                  serviceChannel={config.serviceChannel}
                />

                {isSteamDeck && (
                  <div className="official-links-container">
                    {(["lsfg", "mako"] as const).map((engine) => {
                      const active = getFrameGenerationMode(config) === engine;
                      return (
                        <button
                          key={engine}
                          className="official-link-btn frame-generation-btn"
                          aria-disabled={controlsLocked}
                          onClick={() =>
                            void changeGraphics(
                              "frameGenerationMode",
                              toggleFrameGenerationMode(
                                getFrameGenerationMode(config),
                                engine,
                              ),
                            )
                          }
                          title={
                            !makoUsesDx12
                              ? "카카오 실행용 설정입니다. GGG 직접 실행에는 적용되지 않습니다."
                              : engine === "mako"
                              ? `MAKO를 켜면 ${config.activeGame} 렌더러가 DirectX 12로 변경됩니다.`
                              : "LSFG-VK 세부 설정은 Decky의 POE2 Launcher 프로필에서 변경하세요."
                          }
                          aria-pressed={active}
                        >
                          {engine === "lsfg" ? "LSFG-VK" : "MAKO"}{" "}
                          {active ? "ON" : "OFF"}
                        </button>
                      );
                    })}
                  </div>
                )}

                {isSteamDeck && config.serviceChannel === "Kakao Games" && config.activeGame === "POE2" && (
                  <div className="fsr-lite-controls">
                    <button
                      className="official-link-btn frame-generation-btn fsr-lite-btn"
                      aria-pressed={config.fsrLiteEnabled}
                      disabled={controlsLocked}
                      onClick={() =>
                        void changeGraphics("fsrLiteEnabled", !config.fsrLiteEnabled)
                      }
                      title="게임 종료 후 변경할 수 있습니다. FSR 4.1.2 INT8 Lite를 켤 때마다 OptiScaler 설정이 런처 기본값으로 초기화됩니다."
                    >
                      {graphicsAction === "fsr"
                        ? "FSR 적용 중…"
                        : `FSR 4.1.2 ${config.fsrLiteEnabled ? "ON" : "OFF"}`}
                    </button>
                  </div>
                )}
                {(configError || graphicsError) && !isSettingsOpen && (
                  <div role="alert" className="graphics-error">
                    {configError || graphicsError}
                  </div>
                )}

                {/* [SteamDeck] PoE1 무음 모드 — 필터 알림음만 남기고 음향을
                    꺼서 성능 향상 (production_Config.ini 편집, 재실행 시 적용) */}
                {isSteamDeck && config.activeGame === "POE1" && (
                  <button
                    aria-disabled={controlsLocked}
                    aria-pressed={config.poe1QuietSoundEnabled === true}
                    onClick={() => void changeGraphics("poe1QuietSoundEnabled", !config.poe1QuietSoundEnabled)}
                    title="게임 음향을 꺼서 성능을 올립니다 (아이템 필터 알림음만 유지) — 변경 후 게임을 다시 실행하면 적용됩니다"
                    style={{
                      width: "340px",
                      margin: "4px 0",
                      padding: "6px 12px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "8px",
                      background:
                        config.poe1QuietSoundEnabled === true
                          ? "var(--theme-accent)"
                          : "rgba(0, 0, 0, 0.45)",
                      color:
                        config.poe1QuietSoundEnabled === true ? "#000" : "#ddd",
                      border: "1px solid var(--theme-accent)",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <svg
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                      style={{ flexShrink: 0 }}
                    >
                      {/* 스피커 본체 */}
                      <path d="M3 9v6h4l5 4.5v-15L7 9H3z" />
                      {config.poe1QuietSoundEnabled === true ? (
                        /* 음소거 X */
                        <path
                          d="M15.5 9.5l5 5m0-5l-5 5"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          fill="none"
                        />
                      ) : (
                        /* 음파 */
                        <path
                          d="M15.5 8.5a5 5 0 010 7M18 6a9 9 0 010 12"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          fill="none"
                        />
                      )}
                    </svg>
                    무음 모드(필터음만){" "}
                    {config.poe1QuietSoundEnabled === true ? "ON" : "OFF"}
                  </button>
                )}

                <GameStartButton
                  onClick={handleGameStart}
                  label={
                    graphicsAction === "fsr"
                      ? "FSR 설치·제거 중…"
                      : graphicsAction === "dx12"
                        ? "DirectX 12 적용 중…"
                        : graphicsAction === "engine"
                          ? "프레임 생성 설정 중…"
                          : graphicsAction === "sound"
                            ? "게임 음향 적용 중…"
                            : configError ? "설정 다시 읽기" : gameStartButtonLabel
                  }
                  disabled={isButtonDisabled}
                  className={isButtonDisabled ? "disabled" : ""}
                  style={
                    isButtonDisabled
                      ? {
                          opacity: 0.5,
                          cursor: "not-allowed",
                          pointerEvents: "none",
                        }
                      : {}
                  }
                />

                {/* Progress Info Message */}
                <div
                  className={
                    shouldShowGamePathManualPrompt
                      ? "active-status-message with-action"
                      : "active-status-message"
                  }
                  style={{
                    height: "20px",
                    marginTop: "2px",
                    marginBottom: "2px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--theme-accent)",
                    fontSize: "13px",
                    fontWeight: 500,
                    textShadow: "0 1px 2px rgba(0,0,0,0.5)",
                    opacity: !statusPending && activeStatusMessage ? 1 : 0,
                    transition: "opacity 0.3s ease-in-out",
                  }}
                >
                  {shouldShowGamePathManualPrompt && !statusPending ? (
                    <>
                      <span>이미 게임이 설치되어 있나요?</span>
                      <button
                        type="button"
                        className="status-manual-path-button"
                        disabled={controlsLocked}
                        onClick={() =>
                          void openGamePathModal(
                            "missing",
                            config.serviceChannel,
                            config.activeGame,
                            { highlightManual: true },
                          )
                        }
                      >
                        수동 설정
                      </button>
                    </>
                  ) : (
                    activeStatusMessage || " "
                  )}
                </div>

                {/* Company Logos - Removed and moved to Service Channel Dropdown */}
                <div className="company-logos" style={{ display: "none" }} />
              </div>
            </div>

            {/* === Right Panel: Content Area === */}
            <div className="right-panel">
              <div className="news-refresh-toolbar">
                <div className="news-open-mode-panel">
                  {newsModeStatus === "error" ? (
                    <span role="alert" className="news-open-mode-label">게시글 보기 저장 실패</span>
                  ) : (
                    <span className="news-open-mode-label">게시글 보기:</span>
                  )}
                  <div
                    className="news-open-mode-toggle"
                    role="group"
                    aria-label="게시글 열기 방식"
                  >
                    {NEWS_OPEN_MODE_OPTIONS.map((option) => (
                      <button
                        key={option.mode}
                        className={`news-open-mode-button ${
                          currentNewsOpenMode === option.mode ? "active" : ""
                        }`}
                        disabled={!isConfigLoaded || newsModeStatus === "saving"}
                        onClick={() => void handleNewsOpenModeChange(option.mode)}
                        title={option.label}
                        aria-label={option.label}
                        aria-pressed={currentNewsOpenMode === option.mode}
                        type="button"
                      >
                        <span className="material-symbols-outlined">
                          {option.icon}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="news-refresh-status-panel">
                  <span className="news-refresh-toolbar-time">
                    {formatNewsRefreshTime(newsLastUpdatedAt)}
                  </span>
                  <button
                    className="news-refresh-toolbar-button"
                    onClick={handleManualNewsRefresh}
                    disabled={isNewsRefreshing}
                    title="전체 게시판 새로고침"
                    aria-label="전체 게시판 새로고침"
                    type="button"
                  >
                    <span
                      className={`material-symbols-outlined ${
                        isNewsRefreshing ? "spinning" : ""
                      }`}
                    >
                      refresh
                    </span>
                  </button>
                </div>
              </div>
              <div className="dev-notice-container">
                <NewsSection
                  title="개발자 공지사항"
                  items={devNotices}
                  forumUrl=""
                  openMode={currentNewsOpenMode}
                  onRead={handleDevRead}
                  onShowModal={handleNoticeClick}
                  isDevSection={true}
                  headerVariant="long"
                />
              </div>
              {isConfigLoaded && (
                <NewsDashboard
                  activeGame={config.activeGame}
                  serviceChannel={config.serviceChannel}
                  openMode={currentNewsOpenMode}
                  onItemClick={handleNoticeClick}
                />
              )}
            </div>
          </div>

          {/* Footer Section (Button + Image Separation) */}
          <div className="footer-section">
            {/* 1. Background Image Wrapper (Clipped) */}
            <div className="footer-bg-wrapper">
              <img
                src={bannerBottom}
                className="footer-bg-image"
                alt="Footer Banner"
              />
            </div>

            {/* 2. Content Overlay (Text & Icon) */}
            <div className="footer-content">
              <span className="credits-text">Powered by NERDHEAD LAB</span>
              <a
                href={SUPPORT_URLS.GITHUB_REPO}
                target="_blank"
                className="github-link"
              >
                <img
                  src={iconGithub}
                  className="github-icon"
                  alt="GitHub Repo"
                />
              </a>
            </div>
          </div>
        </div>
      </div>}
      <ThemeRevalidator />
    </>
  );
}

export default App;
