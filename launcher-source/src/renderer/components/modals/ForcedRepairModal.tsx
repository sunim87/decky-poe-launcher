import React, { useState } from "react";

import "./ForcedRepairModal.css";
import { isPatchRevision } from "../../../shared/version";
import { VersionService } from "../../services/VersionService";

export interface VersionInfo {
  version: string;
  webRoot: string;
  timestamp: string | number;
}

export interface ForcedRepairModalProps {
  isOpen: boolean;
  busy?: boolean;
  gameId: string;
  serviceId: string;
  versionInfo: VersionInfo;
  remoteVersion?: string;
  onCancel: () => void;
  onConfirm: (manualVersion: string) => void;
}

export const ForcedRepairModal: React.FC<ForcedRepairModalProps> = ({
  isOpen,
  busy = false,
  gameId,
  serviceId,
  versionInfo,
  remoteVersion,
  onCancel,
  onConfirm,
}) => {
  const [version, setVersion] = useState(versionInfo.version);

  if (!isOpen) return null;

  const revision = version.trim();
  const valid = isPatchRevision(revision);
  const canRepair = valid && !!versionInfo.webRoot && !busy;
  const handleConfirm = () => {
    if (canRepair) onConfirm(revision);
  };

  const lastDetected = versionInfo.timestamp;

  return (
    <div className="forced-repair-overlay" onClick={busy ? undefined : onCancel}>
      <div
        className="forced-repair-content"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="forced-header">
          <span className="material-symbols-outlined icon">build</span>
          <h2>실행 파일 강제 복구</h2>
        </div>

        <div className="forced-body">
          <p>
            원격 서버 정보와 로컬 로그를 비교하여 확인된 최신 버전을 기반으로
            실행 파일을 강제 복구합니다. 기존 파일이 손상되었거나 실행되지 않는
            경우, 해당 버전의 최신 파일을 다시 다운로드하여 원본 상태로
            복구합니다.
          </p>

          <div
            className="patch-info-summary"
            style={{ fontSize: "13px", color: "#888", marginBottom: "14px" }}
          >
            복구 대상은 <strong>{gameId}</strong> / {serviceId}입니다.
          </div>

          <div className="version-edit-container">
            <div className="version-field">
              <label className="version-label" htmlFor="repair-version">
                복구 대상 버전
              </label>
              <input
                id="repair-version"
                disabled={busy}
                aria-invalid={!valid}
                type="text"
                className="version-input"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                placeholder="3.25.1.0"
              />
              <div className="version-info-sub">
                {!versionInfo.webRoot ? (
                  <div role="alert">
                    패치 서버 주소가 없습니다. 인터넷 연결을 확인한 뒤 복구 창을
                    다시 열어 주세요.
                  </div>
                ) : !valid ? (
                  <div role="alert">
                    버전을 3.25.1.0처럼 숫자와 점으로 입력해 주세요.
                  </div>
                ) : revision !== versionInfo.version ? (
                  <div>직접 입력한 버전으로 복구합니다.</div>
                ) : remoteVersion &&
                  VersionService.compareVersions(
                    remoteVersion,
                    versionInfo.version,
                  ) >= 0 ? (
                  <div
                    style={{
                      color: "var(--theme-accent)",
                      marginBottom: "6px",
                      display: "flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    <span
                      className="material-symbols-outlined"
                      style={{ fontSize: "14px" }}
                    >
                      info
                    </span>
                    <span>원격 서버에서 확인된 최신 권장 버전입니다.</span>
                  </div>
                ) : (
                  <div
                    style={{
                      color: "#aaa",
                      marginBottom: "6px",
                      display: "flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    <span
                      className="material-symbols-outlined"
                      style={{ fontSize: "14px" }}
                    >
                      history
                    </span>
                    <span>로컬 로그에서 마지막으로 감지된 버전입니다.</span>
                  </div>
                )}

                {lastDetected && lastDetected !== 0 ? (
                  <span>
                    마지막 감지{" "}
                    {(() => {
                      const d = new Date(
                        typeof lastDetected === "string" &&
                          /^\d+$/.test(lastDetected)
                          ? Number(lastDetected)
                          : lastDetected,
                      );
                      return d.toString() === "Invalid Date"
                        ? "알 수 없음"
                        : d.toLocaleString();
                    })()}
                  </span>
                ) : (
                  <span>* 버전을 정확히 입력해주세요.</span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="forced-actions">
          <button className="btn-cancel" disabled={busy} onClick={onCancel}>
            취소
          </button>
          <button
            className="btn-repair"
            disabled={!canRepair}
            onClick={handleConfirm}
          >
            {busy ? "복구 준비 중…" : "복구 시작"}
          </button>
        </div>
      </div>
    </div>
  );
};
