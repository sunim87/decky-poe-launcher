import React from "react";

import "./GamePathDiagnosticModal.css";
import { InstallStorageInfo } from "./InstallStorageInfo";
import {
  ACTIVE_GAMES,
  SERVICE_CHANNELS,
  type ActiveGame,
  type GameInstallPathConfigDiagnostic,
  type GameInstallPathDiagnostics,
  type GameInstallPathRegistryDiagnostic,
  type GameRemovalPreview,
  type GameSetupExit,
  type ServiceChannel,
} from "../../../shared/types";
import { needsPathRecheck } from "../../utils/game-path-protection";
import { SERVICE_CHANNEL_ASSETS } from "../../utils/service-channel-assets";
import { Toast } from "../ui/Toast";

type GamePathSource = "config" | "registry";
type GamePathModalMode = "conflict" | "missing" | "diagnostic";
export type GameSetupState = "running" | GameSetupExit;
type PathDiagnostic =
  | GameInstallPathConfigDiagnostic
  | GameInstallPathRegistryDiagnostic;

interface GamePathDiagnosticModalProps {
  isOpen: boolean;
  mode: GamePathModalMode;
  serviceId: ServiceChannel;
  gameId: ActiveGame;
  diagnostics: GameInstallPathDiagnostics | null;
  busy?: boolean;
  installing?: boolean;
  installError?: string;
  setup?: GameSetupState;
  checkingRemoval?: boolean;
  removalPreview?: Extract<GameRemovalPreview, { ok: true }>;
  removalMessage?: string;
  onPreviewRemoval: () => void;
  onCancelRemoval: () => void;
  onConfirmRemoval: () => void;
  errorMessage?: string;
  highlightManual?: boolean;
  showRegistrySyncConfirm?: boolean;
  showRegistryClearConfirm?: boolean;
  manualSaveToastId?: number;
  onClose: () => void;
  onRetry: () => void;
  onContextChange: (serviceId: ServiceChannel, gameId: ActiveGame) => void;
  onUsePath: (source: GamePathSource) => void;
  onClearPath: (source: GamePathSource) => void;
  onManualSelect: () => void;
  onRegistrySyncConfirmClose: () => void;
  onRegistryClearConfirmClose: () => void;
  onKeepLauncherConfig: () => void;
  onSyncRegistry: () => void;
  onConfirmClearRegistry: () => void;
  onInstall?: () => void;
}

const getStatusIcon = (diagnostic: PathDiagnostic) => {
  if (diagnostic.verification === "valid") return "check_circle";
  if (diagnostic.verification === "missing") return "cancel";
  if (
    diagnostic.verification === "unknown" ||
    diagnostic.state === "context-unavailable" ||
    diagnostic.state === "read-failed"
  ) {
    return "warning";
  }
  return "help";
};

const getStatusClass = (diagnostic: PathDiagnostic) => {
  if (diagnostic.verification === "valid") return "is-valid";
  if (diagnostic.verification === "missing") return "is-invalid";
  if (
    diagnostic.verification === "unknown" ||
    diagnostic.state === "context-unavailable" ||
    diagnostic.state === "read-failed"
  ) {
    return "is-unknown";
  }
  return "is-empty";
};

const getStatusText = (diagnostic: PathDiagnostic) => {
  if (diagnostic.recoveryPending) return "복구 필요";
  if (diagnostic.recoveryCheckFailed) return "복구 폴더 확인 불가";
  if (diagnostic.verification === "valid") return "확인됨";
  if (diagnostic.verification === "missing") return "실행 파일 없음";
  if (diagnostic.verification === "unknown") return "확인 불가";

  switch (diagnostic.state) {
    case "empty":
      return "미설정";
    case "context-unavailable":
      return "설정 확인 불가";
    case "key-missing":
      return "레지스트리 키 없음";
    case "value-missing":
      return "경로값 없음";
    case "value-empty":
      return "경로값 비어 있음";
    case "read-failed":
      return "레지스트리 확인 실패";
    default:
      return "확인 전";
  }
};

const getEmptyPathText = (source: GamePathSource) => {
  return source === "registry" ? "레지스트리 경로 없음" : "저장된 경로 없음";
};

const getActionText = (source: GamePathSource) => {
  return source === "registry" ? "이 경로 사용" : "설정 경로 유지";
};

const getClearActionText = (source: GamePathSource) => {
  return source === "registry" ? "레지스트리 값 삭제" : "저장된 경로 삭제";
};

const GAME_LABELS: Record<ActiveGame, string> = {
  POE1: "POE1",
  POE2: "POE2",
};

const usePathMenu = () => {
  const [isOpen, setIsOpen] = React.useState(false);
  const selectRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (!selectRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener("mousedown", handleOutsideClick);
    }

    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [isOpen]);

  const dismiss = () => {
    setIsOpen(false);
    selectRef.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (isOpen && event.key === "Escape") {
      event.preventDefault();
      dismiss();
    }
  };
  return { isOpen, selectRef, setIsOpen, dismiss, onKeyDown };
};

const GamePathServiceSelect: React.FC<{
  value: ServiceChannel;
  disabled: boolean;
  onChange: (value: ServiceChannel) => void;
}> = ({ value, disabled, onChange }) => {
  const { isOpen, selectRef, setIsOpen, dismiss, onKeyDown } = usePathMenu();
  const activeInfo = SERVICE_CHANNEL_ASSETS[value];
  return (
    <div
      className="game-path-context-select game-path-service-select"
      ref={selectRef}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className={`game-path-context-trigger ${isOpen ? "is-open" : ""}`}
        disabled={disabled}
        aria-label="서비스 선택"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((current) => !current)}
      >
        <img
          src={activeInfo.logo}
          alt={activeInfo.alt}
          className="game-path-channel-logo"
        />
        <span className="material-symbols-outlined">expand_more</span>
      </button>

      {isOpen && (
        <div className="game-path-context-menu" role="dialog" aria-modal="true" aria-label="서비스 선택">
          {SERVICE_CHANNELS.map((service) => {
            const info = SERVICE_CHANNEL_ASSETS[service];

            return (
              <button
                key={service}
                autoFocus={value === service}
                aria-pressed={value === service}
                type="button"
                className={`game-path-context-item ${
                  value === service ? "is-selected" : ""
                }`}
                onClick={() => {
                  onChange(service);
                  dismiss();
                }}
              >
                <img
                  src={info.logo}
                  alt={info.alt}
                  className="game-path-channel-logo"
                />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

const GamePathGameSelect: React.FC<{
  value: ActiveGame;
  disabled: boolean;
  onChange: (value: ActiveGame) => void;
}> = ({ value, disabled, onChange }) => {
  const { isOpen, selectRef, setIsOpen, dismiss, onKeyDown } = usePathMenu();

  return (
    <div
      className="game-path-context-select game-path-game-select"
      ref={selectRef}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className={`game-path-context-trigger ${isOpen ? "is-open" : ""}`}
        disabled={disabled}
        aria-label="게임 선택"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((current) => !current)}
      >
        <span className="game-path-game-label">{GAME_LABELS[value]}</span>
        <span className="material-symbols-outlined">expand_more</span>
      </button>

      {isOpen && (
        <div className="game-path-context-menu" role="dialog" aria-modal="true" aria-label="게임 선택">
          {ACTIVE_GAMES.map((game) => (
            <button
              key={game}
              autoFocus={value === game}
              aria-pressed={value === game}
              type="button"
              className={`game-path-context-item ${
                value === game ? "is-selected" : ""
              }`}
              onClick={() => {
                onChange(game);
                dismiss();
              }}
            >
              <span className="game-path-game-label">{GAME_LABELS[game]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

const PathOptionCard: React.FC<{
  title: string;
  source: GamePathSource;
  diagnostic: PathDiagnostic;
  recommended: boolean;
  busy: boolean;
  onUsePath: (source: GamePathSource) => void;
  onClearPath: (source: GamePathSource) => void;
  onManualSelect: () => void;
}> = ({
  title,
  source,
  diagnostic,
  recommended,
  busy,
  onUsePath,
  onClearPath,
  onManualSelect,
}) => {
  const canUsePath = Boolean(
    diagnostic.path && diagnostic.verification === "valid",
  );
  const canClearPath = Boolean(diagnostic.path);
  const canReselectConfigPath = Boolean(
    source === "config" &&
    diagnostic.path &&
    diagnostic.verification === "missing",
  );
  const statusClass = getStatusClass(diagnostic);
  const actionDisabled = (!canUsePath && !canReselectConfigPath) || busy;
  const registryDetail =
    diagnostic.source === "registry"
      ? `${diagnostic.registryPath} / ${diagnostic.registryValueName}`
      : null;

  return (
    <section
      className={`game-path-option ${statusClass} ${
        recommended ? "is-recommended" : ""
      }`}
    >
      <div className="game-path-option-head">
        <div>
          <div className="game-path-option-title">{title}</div>
          {registryDetail && (
            <div className="game-path-option-meta">{registryDetail}</div>
          )}
        </div>
        <div className={`game-path-state ${statusClass}`}>
          <span className="material-symbols-outlined">
            {getStatusIcon(diagnostic)}
          </span>
          {getStatusText(diagnostic)}
        </div>
      </div>

      <div
        className={`game-path-option-path ${diagnostic.path ? "" : "is-empty"}`}
        title={diagnostic.path || getEmptyPathText(source)}
      >
        {diagnostic.path || getEmptyPathText(source)}
      </div>

      {diagnostic.error && (
        <div className="game-path-option-error">{diagnostic.error}</div>
      )}

      <div className="game-path-option-actions">
        <button
          type="button"
          className={`game-path-action ${
            recommended ? "primary" : "secondary"
          } ${canReselectConfigPath ? "reselect" : ""}`}
          disabled={actionDisabled}
          onClick={() =>
            canReselectConfigPath ? onManualSelect() : onUsePath(source)
          }
        >
          <span className="material-symbols-outlined">
            {canReselectConfigPath
              ? "folder_open"
              : source === "registry"
                ? "sync_alt"
                : "check"}
          </span>
          {canReselectConfigPath ? "다시 선택" : getActionText(source)}
        </button>

        {canClearPath && (
          <button
            type="button"
            className={`game-path-action path-clear ${
              source === "registry" ? "danger" : "secondary"
            }`}
            disabled={busy || diagnostic.recoveryPending || diagnostic.recoveryCheckFailed}
            onClick={() => onClearPath(source)}
          >
            <span className="material-symbols-outlined">delete</span>
            {getClearActionText(source)}
          </button>
        )}
      </div>
    </section>
  );
};

function formatRemovalSize(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toLocaleString("ko-KR", { maximumFractionDigits: 2 })} ${units[unit]}`;
}

function setupFailure(gameId: ActiveGame, { state, exitCode }: GameSetupExit) {
  const code = exitCode ? ` (종료 코드 ${exitCode})` : "";
  if (state === "unknown")
    return `설치 프로그램이 종료되었지만${code} 설치 결과를 확인하지 못했습니다. 저장 장치 연결을 확인한 뒤 경로를 다시 확인해 주세요.`;
  return (exitCode
    ? `설치가 취소되었거나 완료되지 않았습니다${code}. `
    : `설치 프로그램이 종료되었지만 ${gameId} 실행 파일을 찾지 못했습니다. `) +
    "설치 창이 아직 열려 있으면 먼저 설치를 마쳐 주세요. 이미 다른 폴더에 설치했다면 ‘폴더 선택’을, 설치하지 않았다면 설치를 다시 시도해 주세요.";
}

function GameRemovalDialog({
  serviceId, gameId, busy, preview, onCancelRemoval, onConfirmRemoval,
}: Pick<GamePathDiagnosticModalProps,
  "serviceId" | "gameId" | "busy" | "onCancelRemoval" | "onConfirmRemoval"
> & { preview: Extract<GameRemovalPreview, { ok: true }> }) {
  const [confirming, setConfirming] = React.useState(false);
  const otherGame = gameId === "POE1" ? "POE2" : "POE1";
  return (
    <div className="game-path-modal-overlay" role="alertdialog" aria-modal="true"
      aria-labelledby="game-removal-title" aria-describedby="game-removal-details">
      <div className="game-path-modal game-removal-modal">
        <div className="game-path-modal-body game-path-confirm-content" id="game-removal-details">
          <h3 id="game-removal-title">
            {serviceId} · {gameId} {confirming ? "게임 파일을 영구 삭제할까요?" : "삭제 대상 확인"}
          </h3>
          <p>아래 폴더에서 확인한 게임 파일만 삭제합니다. 삭제한 파일은 복구할 수 없습니다.</p>
          <p>선택한 서비스의 {gameId} 설치 경로 등록(런처·레지스트리)과 패치 예약도 삭제합니다.</p>
          {preview.sharedPayloadKept && (
            <p className="game-removal-shared">
              일반 클라이언트도 있어 공용 데이터(Content.ggpk)는 남겨 둡니다. 아래 용량에서 제외했습니다.
            </p>
          )}
          <p>
            다른 게임({otherGame}), 개인 설정, 공용 스타터, Proton 환경은 유지됩니다.
            로그와 그래픽 추가 파일 등은 폴더에 남을 수 있습니다.
          </p>
          <div className="game-path-confirm-paths">
            <div>
              <span>설치 폴더</span>
              <strong>{preview.path}</strong>
            </div>
          </div>
          <div className="game-removal-size">
            파일 {preview.fileCount.toLocaleString("ko-KR")}개 · {formatRemovalSize(preview.sizeBytes)}
          </div>
        </div>
        {/* Reset focus to Cancel and move the destructive action away from Next. */}
        <footer key={confirming ? "confirm" : "review"}
          className={`game-path-modal-footer${confirming ? " is-final" : ""}`}>
          <button type="button" className="game-path-action ghost"
            autoFocus data-gamepad-cancel disabled={busy} onClick={onCancelRemoval}>
            취소
          </button>
          {confirming ? (
            <button type="button" className="game-path-action danger"
              disabled={busy} onClick={onConfirmRemoval}>
              {busy ? "삭제 중..." : `${gameId} 영구 삭제`}
            </button>
          ) : (
            <button type="button" className="game-path-action primary"
              onClick={() => setConfirming(true)}>
              다음
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

const GamePathDiagnosticModal: React.FC<GamePathDiagnosticModalProps> = ({
  isOpen,
  mode,
  serviceId,
  gameId,
  diagnostics,
  busy = false,
  installing = false,
  installError: requestError,
  setup,
  checkingRemoval,
  removalPreview,
  removalMessage,
  onPreviewRemoval,
  onCancelRemoval,
  onConfirmRemoval,
  errorMessage,
  highlightManual = false,
  showRegistrySyncConfirm = false,
  showRegistryClearConfirm = false,
  manualSaveToastId,
  onRetry,
  onClose,
  onContextChange,
  onUsePath,
  onClearPath,
  onManualSelect,
  onRegistrySyncConfirmClose,
  onRegistryClearConfirmClose,
  onKeepLauncherConfig,
  onSyncRegistry,
  onConfirmClearRegistry,
  onInstall,
}) => {
  const manualRowRef = React.useRef<HTMLDivElement>(null);
  const installButtonRef = React.useRef<HTMLButtonElement>(null);
  const selected = diagnostics?.gameId === gameId && diagnostics.serviceId === serviceId;
  const installed = selected && (
    diagnostics.config.verification === "valid" ||
    diagnostics.registry.verification === "valid"
  );
  const setupExit = setup === "running" ? undefined : setup;
  const setupRunning = setup === "running" && !installed;
  const installError = requestError ??
    (selected && !installed && setupExit ? setupFailure(gameId, setupExit) : undefined);

  React.useEffect(() => {
    if (isOpen && installError && !busy) installButtonRef.current?.focus();
  }, [isOpen, installError, busy]);

  React.useEffect(() => {
    if (!isOpen || !diagnostics || !highlightManual) return;

    const timer = window.setTimeout(() => {
      manualRowRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }, 250);

    return () => window.clearTimeout(timer);
  }, [diagnostics, highlightManual, isOpen]);

  if (!isOpen) return null;
  if (removalPreview) {
    return (
      <GameRemovalDialog
        key={removalPreview.token}
        serviceId={serviceId}
        gameId={gameId}
        busy={busy}
        preview={removalPreview}
        onCancelRemoval={onCancelRemoval}
        onConfirmRemoval={onConfirmRemoval}
      />
    );
  }

  const recoveryPending = selected && (diagnostics.config.recoveryPending || diagnostics.registry.recoveryPending);
  const checkBlocked = selected && needsPathRecheck(diagnostics);
  const guide = setupRunning
    ? `${gameId} 설치 프로그램을 실행했습니다. 열린 설치 창에서 설치를 마쳐 주세요. 설치 프로그램이 종료되면 결과를 확인합니다.`
    : mode === "missing" && installed && !checkBlocked
      ? (setupExit?.exitCode
          ? `설치 프로그램이 오류 코드 ${setupExit.exitCode}로 종료되었지만 ${gameId} 실행 파일은 확인했습니다. `
          : `${gameId} 실행 파일이 있어 덮어쓰지 않도록 설치를 막았습니다. `) +
        "위에서 ‘확인됨’으로 표시된 경로의 " +
        [diagnostics.registry.verification === "valid" && "‘이 경로 사용’",
          diagnostics.config.verification === "valid" && "‘설정 경로 유지’"].filter(Boolean).join(" 또는 ") +
        `를 누른 뒤, 홈에서 ${serviceId} · ${gameId}를 선택하고 ‘게임 시작’을 눌러 주세요.`
      : undefined;
  const subtitle = recoveryPending
    ? "삭제 복구 폴더를 확인한 뒤 경로를 다시 확인해 주세요."
    : checkBlocked
      ? "설치 경로를 확인하지 못했습니다. 저장 장치와 접근 권한을 확인해 주세요."
      : mode === "conflict"
        ? "설정 경로와 레지스트리 경로가 다릅니다."
        : mode === "missing" && selected
          ? installed
            ? `${gameId} 설치 경로를 확인했습니다. 사용할 경로를 선택하세요.`
            : `${gameId} 설치 경로를 찾지 못했습니다.`
          : "서비스와 게임별 설치 경로를 확인합니다.";

  return (
    <div className="game-path-modal-overlay" onClick={busy ? undefined : onClose}>
      <div
        className="game-path-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="game-path-modal-header">
          <div className="game-path-title-group">
            <h2 className="game-path-title">게임 경로 진단</h2>
            <p className="game-path-subtitle">{subtitle}</p>
          </div>
          <div className="game-path-context-controls">
            <GamePathServiceSelect
              value={serviceId}
              disabled={busy}
              onChange={(nextServiceId) =>
                onContextChange(nextServiceId, gameId)
              }
            />
            <GamePathGameSelect
              value={gameId}
              disabled={busy}
              onChange={(nextGameId) => onContextChange(serviceId, nextGameId)}
            />
          </div>
        </header>

        <div className="game-path-modal-body">
          {!selected ? (
            <div className="game-path-loading">
              {busy && <><span className="material-symbols-outlined">sync</span>경로를 확인하는 중...</>}
              {!busy && errorMessage && (
                <button type="button" className="game-path-action secondary retry" onClick={onRetry}>
                  경로 다시 확인
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="game-path-options">
                <PathOptionCard
                  title="레지스트리"
                  source="registry"
                  diagnostic={diagnostics.registry}
                  recommended={diagnostics.recommendedSource === "registry"}
                  busy={busy}
                  onUsePath={onUsePath}
                  onClearPath={onClearPath}
                  onManualSelect={onManualSelect}
                />
                <PathOptionCard
                  title="런처 내 설정"
                  source="config"
                  diagnostic={diagnostics.config}
                  recommended={diagnostics.recommendedSource === "config"}
                  busy={busy}
                  onUsePath={onUsePath}
                  onClearPath={onClearPath}
                  onManualSelect={onManualSelect}
                />
              </div>

              <div
                ref={manualRowRef}
                className={`game-path-manual-row ${
                  highlightManual ? "is-highlighted" : ""
                }`}
              >
                <div>
                  <strong>수동 설정</strong>
                  <span>
                    선택한 폴더 안에 {diagnostics.executableName}가 있어야
                    합니다.
                  </span>
                </div>
                <button
                  type="button"
                  className="game-path-action secondary"
                  disabled={busy}
                  onClick={onManualSelect}
                >
                  <span className="material-symbols-outlined">folder_open</span>
                  폴더 선택
                </button>
              </div>
            </>
          )}
        </div>

        {onInstall && selected && !installed && !checkBlocked && (
          <InstallStorageInfo key={`${serviceId}/${gameId}`}
            serviceId={serviceId} gameId={gameId} diagnostics={diagnostics} />
        )}

        {guide && !installError && !errorMessage && (
          <div className="game-path-error-banner" role="status">
            <span className="material-symbols-outlined" aria-hidden="true">info</span>
            <span>{guide}</span>
          </div>
        )}

        {(installError || errorMessage || removalMessage) && (
          <div className="game-path-error-banner" role={installError || errorMessage ? "alert" : "status"}>
            <span className="material-symbols-outlined" aria-hidden="true">
              {installError || errorMessage ? "error" : "check_circle"}
            </span>
            <span>{installError ? `${gameId} · ${installError}` : [removalMessage, errorMessage].filter(Boolean).join(" ")}</span>
          </div>
        )}

        <footer className="game-path-modal-footer">
          {mode === "diagnostic" && (
            <button type="button" className="game-path-action game-remove-action"
              disabled={busy || checkBlocked || !installed} onClick={onPreviewRemoval}>
              <span className="material-symbols-outlined" aria-hidden="true">delete</span>
              {checkingRemoval ? "삭제 대상 확인 중..." : `${gameId} 게임 삭제`}
            </button>
          )}
          <button
            type="button"
            className="game-path-action ghost"
            disabled={busy}
            data-gamepad-cancel
            onClick={onClose}
          >
            닫기
          </button>
          {checkBlocked ? (
            <button type="button" className="game-path-action secondary retry" disabled={busy} onClick={onRetry}>
              경로 다시 확인
            </button>
          ) : onInstall && (
            <button
              ref={installButtonRef}
              type="button"
              className="game-path-action primary"
              disabled={busy || !selected || installed || setupRunning}
              onClick={onInstall}
            >
              <span className="material-symbols-outlined" aria-hidden="true">
                {installed ? "check" : serviceId === "GGG" ? "open_in_new" : installError ? "refresh" : "download"}
              </span>
              {installing ? "설치 프로그램 준비 중..."
                : installed ? "설치 경로 확인됨"
                : setupRunning ? "설치 프로그램 실행 중"
                : serviceId === "GGG" ? "공식 다운로드 페이지 열기"
                : installError ? "설치 재시도" : "설치하기"}
            </button>
          )}
        </footer>

        {showRegistrySyncConfirm &&
          diagnostics?.config.path &&
          diagnostics?.registry.path && (
            <div className="game-path-confirm-overlay">
              <div
                className="game-path-confirm-dialog"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="game-path-confirm-icon">
                  <span className="material-symbols-outlined">warning</span>
                </div>
                <div className="game-path-confirm-content">
                  <h3>레지스트리 설치 경로를 변경할까요?</h3>
                  <p>
                    레지스트리는 게임이 설치될 때 게임 쪽에서 자동으로 추가하는
                    값입니다. 현재 값이 왜 손상되었거나 달라졌는지는 런처에서 알
                    수 없습니다.
                  </p>
                  <p>
                    이 값은 런처 외부의 게임 실행/패치 프로그램에서도 사용될 수
                    있습니다. 잘못된 경로로 변경하면 일반적인 실행 환경에서도
                    게임을 찾지 못할 수 있습니다.
                  </p>
                  <div className="game-path-confirm-paths">
                    <div>
                      <span>변경 전</span>
                      <strong>{diagnostics.registry.path}</strong>
                    </div>
                    <div>
                      <span>변경 후</span>
                      <strong>{diagnostics.config.path}</strong>
                    </div>
                  </div>
                </div>
                <div className="game-path-confirm-actions">
                  <button
                    type="button"
                    className="game-path-action ghost"
                    disabled={busy}
                    data-gamepad-cancel
                    onClick={onRegistrySyncConfirmClose}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    className="game-path-action secondary"
                    disabled={busy}
                    onClick={onKeepLauncherConfig}
                  >
                    런처 내 설정만 사용
                  </button>
                  <button
                    type="button"
                    className="game-path-action danger"
                    disabled={busy || diagnostics.registry.recoveryPending || diagnostics.registry.recoveryCheckFailed}
                    onClick={onSyncRegistry}
                  >
                    <span className="material-symbols-outlined">warning</span>
                    레지스트리에 반영
                  </button>
                </div>
              </div>
            </div>
          )}

        {showRegistryClearConfirm && diagnostics?.registry.path && (
          <div className="game-path-confirm-overlay">
            <div
              className="game-path-confirm-dialog is-danger"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="game-path-confirm-icon">
                <span className="material-symbols-outlined">warning</span>
              </div>
              <div className="game-path-confirm-content">
                <h3>레지스트리 설치 경로를 삭제할까요?</h3>
                <p>
                  레지스트리는 게임이 설치될 때 게임 쪽에서 자동으로 추가하는
                  값입니다. 현재 값이 왜 손상되었거나 달라졌는지는 런처에서 알
                  수 없습니다.
                </p>
                <p>
                  삭제하면 런처 외부의 게임 실행/패치 프로그램에서 게임 경로를
                  찾지 못할 수 있습니다.
                </p>
                <div className="game-path-confirm-paths">
                  <div>
                    <span>삭제 대상</span>
                    <strong>{diagnostics.registry.path}</strong>
                  </div>
                </div>
              </div>
              <div className="game-path-confirm-actions">
                <button
                  type="button"
                  className="game-path-action ghost"
                  disabled={busy}
                  data-gamepad-cancel
                  onClick={onRegistryClearConfirmClose}
                >
                  취소
                </button>
                <button
                  type="button"
                  className="game-path-action danger"
                  disabled={busy || diagnostics.registry.recoveryPending || diagnostics.registry.recoveryCheckFailed}
                  onClick={onConfirmClearRegistry}
                >
                  <span className="material-symbols-outlined">delete</span>
                  레지스트리 값 삭제
                </button>
              </div>
            </div>
          </div>
        )}

        {manualSaveToastId && (
          <Toast
            key={manualSaveToastId}
            message="게임 경로가 저장되었습니다."
            visible
            variant="success"
          />
        )}
      </div>
    </div>
  );
};

export default GamePathDiagnosticModal;
