import React, { useState, useEffect } from "react";

import "./OnboardingModal.css";
import { KAKAO_GAMES_STARTER_DOWNLOAD_URL } from "../../../shared/urls";
import gifHowToUse from "../../assets/settings/how-to-use-tooltip.gif";
import imgUacTooltip from "../../assets/settings/uac-tooltip.png";

import type { AppConfig } from "../../../shared/types";

type OnboardingConfig = Pick<
  AppConfig, "showOnboarding" | "autoFixPatchError" | "autoGameStartAfterFix" | "backupPatchFiles"
>;
interface Props {
  config: OnboardingConfig;
  onSave: (key: keyof OnboardingConfig, value: boolean) => Promise<void>;
}

export const OnboardingModal: React.FC<Props> = ({ config, onSave }) => {
  const [step, setStep] = useState(1);
  const [uacBypass, setUacBypass] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saving = React.useRef(false);
  const { autoFixPatchError: autoFix, autoGameStartAfterFix: autoStart, backupPatchFiles: backup } = config;

  useEffect(() => {
    if (step !== 2 || uacBypass !== undefined) return;
    let active = true;
    window.electronAPI.isUACBypassEnabled().then((enabled) => {
      if (active) setUacBypass(enabled);
    }).catch(() => {
      if (active) setError("권한 설정을 확인하지 못했습니다. 다음 단계로 넘어갈 수 있습니다.");
    });
    return () => { active = false; };
  }, [step, uacBypass]);

  const save = async (action: () => Promise<void>) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError("설정을 저장하지 못했습니다. 다시 시도해 주세요.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const goTo = (next: number) => {
    if (saving.current) return;
    setError("");
    setStep(next);
  };
  const toggleUac = async () => {
    const result = uacBypass
      ? await window.electronAPI.disableUACBypass()
      : await window.electronAPI.enableUACBypass();
    if (result) setUacBypass(!uacBypass);
    else setError("권한 설정을 변경하지 못했습니다.");
  };

  return (
    <div className="onboarding-modal-overlay">
      <div className="onboarding-modal-content">
        <div className="onboarding-header">
          <div className="icon">
            <span className="material-symbols-outlined">
              {step === 1
                ? "info"
                : step === 2
                  ? "verified_user"
                  : step === 3
                    ? "build_circle"
                    : "rocket_launch"}
            </span>
          </div>
          <div className="header-text">
            <h2>
              {step === 1
                ? "런처 시작 안내 및 고지"
                : step === 2
                  ? "카카오게임즈 스타터 권한 설정"
                  : step === 3
                    ? "패치 복구 설정"
                    : "설정 완료"}
            </h2>
            <div className="step-indicator">단계 {step} / 4</div>
          </div>
        </div>

        <div className="onboarding-body">
          {step === 1 && (
            <div className="step-content">
              <section className="notice-section">
                <h3>📊 서비스 수집 및 안내</h3>
                <p>
                  앱의 서비스 개선 및 통계 분석을 위해 MAU 등의 익명 데이터가
                  수집될 수 있습니다. 또한, 안정적인 서비스 유지를 위해 추후 앱
                  우측 영역에 소정의 광고가 포함될 수 있음을 안내드립니다.
                </p>
              </section>

              <section className="notice-section">
                <h3>🔏 디지털 서명 관련 안내</h3>
                <p>
                  현재 프로그램의 <strong>디지털 서명(코드 서명)</strong>{" "}
                  인증서가 발급되지 않은 상태입니다. 이로 인해 다음과 같은
                  현상이 발생할 수 있습니다:
                </p>
                <ul className="sub-text" style={{ paddingLeft: "20px" }}>
                  <li>
                    <strong>자동 업데이트 제한</strong>: 윈도우 보안 정책에 의해
                    디펜더 알림이 발생하며, 백그라운드 자동 업데이트가 불가능할
                    수 있습니다.
                  </li>
                  <li>
                    <strong>
                      <span className="alert-text">백신 오탐지</span>
                    </strong>
                    : 일부 백신 프로그램의 기계적 패턴 검사(Heuristic)에서
                    디지털 서명이 없는 파일을 의심으로 검출할 수 있으나 실질적인
                    위험은 없습니다.
                  </li>
                </ul>
                <p className="sub-text">
                  인증서 발급에는 상당한 유지 비용이 발생하며, 사용자 기반이
                  확보되는 대로 발급을 진행하여 더욱 편리한 환경을 제공할
                  예정입니다.
                </p>
              </section>

              <section className="notice-section highlight">
                <h3>⚠️ 기존 사용자 주의사항</h3>
                <p>
                  기존에 <strong>'POE2 Kakao Patch Butler'</strong>를
                  사용하셨다면, 충돌 방지를 위해 해당 툴의 모든 옵션을
                  비활성화하고 삭제한 뒤 본 런처를 이용해 주시기 바랍니다.
                </p>
              </section>
            </div>
          )}

          {step === 2 && (
            <div className="step-content">
              <div className="uac-explanation">
                <p>
                  카카오게임즈에서 게임 실행 시 매번 나타나는{" "}
                  <strong>UAC(사용자 계정 컨트롤) 확인 창</strong>을
                  건너뛰시겠습니까?
                </p>
                <p className="sub-text">
                  이 설정은 윈도우 호환성 레이어를 활용한 최적화된
                  방식(RUNASINVOKER)으로 동작합니다.
                </p>
              </div>

              {!uacBypass && (
                <div
                  className="notice-section highlight"
                  style={{
                    marginTop: "12px",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                  }}
                  onClick={() =>
                    window.open(KAKAO_GAMES_STARTER_DOWNLOAD_URL, "_blank")
                  }
                >
                  <span
                    className="material-symbols-outlined"
                    style={{ fontSize: "18px", color: "#fa5252" }}
                  >
                    warning
                  </span>
                  <p
                    style={{
                      margin: 0,
                      fontSize: "12px",
                      color: "#eee",
                      textDecoration: "underline",
                      textUnderlineOffset: "2px",
                    }}
                  >
                    활성화가 되지 않을 경우, 여기를 클릭하여 카카오게임즈
                    스타터를 재설치하고 다시 시도해 주세요.
                  </p>
                </div>
              )}

              <div
                className={`uac-card ${uacBypass ? "active" : ""} ${busy || uacBypass === undefined ? "disabled" : ""}`}
                role="button"
                tabIndex={0}
                aria-pressed={uacBypass}
                aria-disabled={busy || uacBypass === undefined}
                onClick={() => uacBypass !== undefined && save(toggleUac)}
              >
                <div className="uac-card-info">
                  <span className="material-symbols-outlined">
                    {uacBypass ? "verified_user" : "security"}
                  </span>
                  <div className="uac-card-text">
                    <div className="uac-card-title">
                      카카오게임즈 스타터 UAC 우회
                    </div>
                    <div className="uac-card-desc">
                      {uacBypass
                        ? "현재 적용됨 (실행 시 창 안뜸)"
                        : "클릭하여 활성화 (실행 시 창 안뜸)"}
                    </div>
                  </div>
                </div>
                <div className={`uac-toggle ${uacBypass ? "is-active" : ""}`}>
                  <div className="toggle-knob"></div>
                </div>
              </div>

              <div className="uac-preview-container">
                <img
                  src={imgUacTooltip}
                  alt="UAC Preview"
                  className="uac-preview-img"
                />
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="step-content">
              <div className="uac-explanation">
                <p>
                  게임 실행에 문제가 생겼을 때(패치 오류 등), 런처가
                  <strong>자동으로 복구</strong>하도록 설정하시겠습니까?
                </p>
              </div>

              {/* 1. Auto Fix Patch Error */}
              <div
                className={`uac-card ${autoFix ? "active" : ""}`}
                role="button"
                tabIndex={0}
                aria-pressed={autoFix}
                aria-disabled={busy}
                onClick={() => save(() => onSave("autoFixPatchError", !autoFix))}
              >
                <div className="uac-card-info">
                  <span className="material-symbols-outlined">autorenew</span>
                  <div className="uac-card-text">
                    <div className="uac-card-title">
                      패치 오류 자동 수정 (Auto Fix)
                    </div>
                    <div className="uac-card-desc">
                      게임 실행 로그에서 패치 오류가 감지되면, 확인 창 없이 즉시
                      복구를 진행합니다.
                    </div>
                  </div>
                </div>
                <div className={`uac-toggle ${autoFix ? "is-active" : ""}`}>
                  <div className="toggle-knob"></div>
                </div>
              </div>

              {/* 2. Auto Start Game (Depends on Auto Fix) */}
              <div
                className={`uac-card is-dependent ${autoFix && autoStart ? "active" : ""} ${!autoFix ? "disabled" : ""}`}
                style={{
                  opacity: autoFix ? 1 : 0.5,
                  pointerEvents: autoFix ? "auto" : "none",
                }}
                role="button"
                tabIndex={0}
                aria-pressed={autoFix && autoStart}
                aria-disabled={!autoFix || busy}
                onClick={() => autoFix && save(() => onSave("autoGameStartAfterFix", !autoStart))}
              >
                <div className="uac-card-info">
                  <span className="material-symbols-outlined">play_circle</span>
                  <div className="uac-card-text">
                    <div className="uac-card-title">
                      패치 복구 후 게임 자동 시작
                    </div>
                    <div className="uac-card-desc">
                      패치 오류 자동 수정이 완료되면, 해당 서비스를 통해 게임을
                      자동으로 실행합니다.
                    </div>
                  </div>
                </div>
                <div className={`uac-toggle ${autoStart ? "is-active" : ""}`}>
                  <div className="toggle-knob"></div>
                </div>
              </div>

              {/* 3. Backup Patch Files */}
              <div
                className={`uac-card ${backup ? "active" : ""}`}
                style={{ marginTop: "20px" }}
                role="button"
                tabIndex={0}
                aria-pressed={backup}
                aria-disabled={busy}
                onClick={() => save(() => onSave("backupPatchFiles", !backup))}
              >
                <div className="uac-card-info">
                  <span className="material-symbols-outlined">save</span>
                  <div className="uac-card-text">
                    <div className="uac-card-title">
                      패치 파일 백업 (Backup)
                    </div>
                    <div className="uac-card-desc">
                      패치 파일 교체 시 원본 파일을 안전한 곳(.patch_backups)에
                      보관합니다.
                    </div>
                  </div>
                </div>
                <div className={`uac-toggle ${backup ? "is-active" : ""}`}>
                  <div className="toggle-knob"></div>
                </div>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="step-content final-step">
              <div className="welcome-box">
                <span className="material-symbols-outlined large">
                  auto_awesome
                </span>
                <h3>준비가 완료되었습니다!</h3>
                <p>
                  이제 최적화된 환경에서 <strong>PoE & PoE 2</strong>를 즐기실
                  수 있습니다.
                </p>
              </div>

              <div className="switcher-guide-box">
                <img
                  src={gifHowToUse}
                  alt="Game Switcher Guide"
                  className="switcher-gif"
                />
                <div className="switcher-text">
                  <span className="material-symbols-outlined">
                    swap_horizontal_circle
                  </span>
                  <p>
                    좌측 상단의 게임 아이콘을 클릭하여 언제든지 <br />
                    <strong>PoE & PoE 2</strong> 사이를 즉시 전환할 수 있습니다.
                  </p>
                </div>
              </div>

              <div className="automation-guide-box">
                <span className="material-symbols-outlined">
                  settings_suggest
                </span>
                <p>
                  자동 패치 및 데이터 동기화 등 상세 기능은{" "}
                  <strong>[설정]</strong> 메뉴에서 확인하실 수 있습니다.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="onboarding-footer">
          {error && <span role="alert">{error}</span>}
          {step > 1 && (
            <button className="btn-prev" data-gamepad-cancel disabled={busy} onClick={() => goTo(step - 1)}>
              이전
            </button>
          )}
          <button
            className="btn-next"
            disabled={busy}
            onClick={() => step === 4 ? save(() => onSave("showOnboarding", false)) : goTo(step + 1)}
          >
            {step === 4 ? "시작하기" : "다음 단계"}
          </button>
        </div>
      </div>
    </div>
  );
};
