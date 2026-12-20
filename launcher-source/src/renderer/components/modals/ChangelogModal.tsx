import React, { useEffect, useState } from "react";

import { ChangelogItem } from "../../../shared/types";
import ChangelogView from "../ui/ChangelogView";

import "../ui/ChangelogView.css";

interface ChangelogModalProps {
  changelogs: ChangelogItem[] | null;
  oldVersion?: string;
  newVersion?: string;
  onClose: () => void;
}

const ChangelogModal: React.FC<ChangelogModalProps> = ({
  changelogs,
  oldVersion,
  newVersion,
  onClose,
}) => {
  const [isVisible, setIsVisible] = useState(false);
  const [manualLogs, setManualLogs] = useState<ChangelogItem[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const closeTimer = React.useRef<number | null>(null);
  const logs = changelogs ?? manualLogs;

  // Own the request here so a canceled read cannot reopen this modal later.
  useEffect(() => {
    if (changelogs !== null) return;
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const items = await window.electronAPI.getAllChangelogs();
        if (active) setManualLogs(items ?? []);
      } catch {
        if (active) setManualLogs([]);
      }
    });
    return () => { active = false; };
  }, [changelogs, attempt]);

  useEffect(() => {
    // Fade-in animation
    const timer = window.setTimeout(() => {
      if (closeTimer.current === null) setIsVisible(true);
    }, 10);
    return () => {
      window.clearTimeout(timer);
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    };
  }, []);

  const handleClose = () => {
    if (closeTimer.current !== null) return;
    setIsVisible(false);
    closeTimer.current = window.setTimeout(onClose, 300);
  };

  return (
    <div
      className={`changelog-overlay ${isVisible ? "visible" : ""}`}
      onClick={handleClose}
    >
      <div className="changelog-modal" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="changelog-header">
          <div className="changelog-header-title">
            <h2>
              {oldVersion && newVersion
                ? `패치 노트 (${oldVersion} → ${newVersion})`
                : "전체 패치 노트"}
            </h2>
            <p>
              PoE Unofficial Launcher의 새로운 기능과 수정사항을 확인하세요.
            </p>
          </div>
          <button onClick={handleClose} className="changelog-close-x">
            &times;
          </button>
        </div>

        {/* Content Area - Reuse ChangelogView */}
        <div className="changelog-content">
          {logs === null ? (
            <span role="status">패치 노트를 불러오는 중…</span>
          ) : logs.length ? (
            <ChangelogView changelogs={logs} />
          ) : (
            <>
              <span role="status">표시할 패치 노트가 없습니다.</span>
              {changelogs === null && (
                <button className="changelog-confirm-btn changelog-retry"
                  onClick={() => {
                    setManualLogs(null);
                    setAttempt((current) => current + 1);
                  }}>
                  다시 시도
                </button>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="changelog-footer">
          <button onClick={handleClose} className="changelog-confirm-btn">
            확인
          </button>
        </div>
      </div>
    </div>
  );
};

export default ChangelogModal;
