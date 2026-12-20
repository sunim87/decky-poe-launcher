import React from "react";
import "./ConfirmModal.css";

export interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  variant?: "primary" | "danger";
  onConfirm: () => void;
  onCancel: () => void;
  timeoutSeconds?: number;
}

const ConfirmModal: React.FC<ConfirmModalProps> = ({
  isOpen,
  title,
  message,
  confirmText = "확인",
  cancelText = "취소",
  variant = "primary",
  onConfirm,
  onCancel,
  timeoutSeconds,
}) => {
  const [timeLeft, setTimeLeft] = React.useState<number | undefined>(
    timeoutSeconds,
  );
  // A controller and a touch can confirm the same action before React paints
  // its busy state. The parent closes the dialog when the action finishes.
  const settled = React.useRef(false);
  const [confirming, setConfirming] = React.useState(false);
  const cancel = React.useCallback(() => {
    if (settled.current) return;
    settled.current = true;
    onCancel();
  }, [onCancel]);
  const confirm = () => {
    if (settled.current) return;
    settled.current = true;
    setConfirming(true);
    onConfirm();
  };

  // Reset countdown when the modal (re)opens or the timeout prop changes.
  // Render-phase comparison avoids a cascading render from inside an effect.
  const [prevSessionKey, setPrevSessionKey] = React.useState<string>(
    `${isOpen}|${timeoutSeconds ?? ""}`,
  );
  const sessionKey = `${isOpen}|${timeoutSeconds ?? ""}`;
  if (sessionKey !== prevSessionKey) {
    setPrevSessionKey(sessionKey);
    setTimeLeft(timeoutSeconds);
  }

  React.useEffect(() => {
    if (!isOpen || timeoutSeconds === undefined) return;

    let remaining = timeoutSeconds;
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(timer);
        cancel();
      } else {
        setTimeLeft(remaining);
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [isOpen, timeoutSeconds, cancel]);

  if (!isOpen) return null;

  return (
    <div className="confirm-modal-overlay" onClick={cancel}>
      <div
        className={`confirm-modal-content variant-${variant}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          <h2 className="confirm-title">{title}</h2>
        </div>
        <div className="confirm-modal-body">
          <p className="confirm-message">{message}</p>
        </div>
        <div className="confirm-modal-actions">
          <button className="btn-confirm-secondary" data-gamepad-cancel onClick={cancel} disabled={confirming}>
            {cancelText}
            {timeLeft !== undefined ? ` (${timeLeft}s)` : ""}
          </button>
          <button
            className={`btn-confirm-primary btn-${variant}`}
            onClick={confirm}
            disabled={confirming}
          >
            {confirming ? "처리 중…" : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ConfirmModal;
