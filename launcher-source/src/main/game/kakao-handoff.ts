import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { KakaoLoginTrace } from "./kakao-login";

import type { Step } from "./launch-preparation";
import type { KakaoGameId } from "../../shared/kakao-url-policy";

// Compare only successful spawns, not two callbacks for the same click. One
// process-local key and one tag per game. Neither ever enters a report/log.
let key: Buffer | undefined;
const previous = new Map<KakaoGameId, Buffer>();
function comparePrevious(game: KakaoGameId, token: string) {
  try {
    key ??= randomBytes(32);
    const tag = createHmac("sha256", key).update(token).digest();
    const last = previous.get(game);
    previous.set(game, tag);
    if (!last) return "비교 기록 없음";
    return timingSafeEqual(last, tag) ? "동일" : "다름";
  } catch {
    // An unavailable comparison must never break launch or compare across a gap.
    previous.delete(game);
    return "비교 불가";
  }
}

const elapsed = (from: number, to: number) => Math.round(to - from) + "ms";

const pcPrompts = {
  manual: "런처에서 직접 동의",
  device: "기기 설정으로 자동 진행",
  patch: "패치 직후 동의 재사용",
};
export type PCPrompt = keyof typeof pcPrompts;

// The starter protocol contains no authoritative issue or expiry time.
// Only observe local events. Use the wall clock solely for the KST timestamp.
export class KakaoHandoff {
  private readonly click = performance.now();
  readonly login = new KakaoLoginTrace(this.click);
  private page?: number;
  private received?: number;
  private receipts = 0;
  private wallTime = 0;
  private stepStart?: number;
  private longest?: { step: Step; ms: number };
  private rejected?:
    "인코딩 오류" | "토큰 누락" | "사용자 코드 누락" | "두 항목 누락";
  private duplicates = 0;
  private pcAction?: "확인" | "등록";
  private pcPrompt?: PCPrompt;
  private pcBusy = false;
  private pcFinished = -Infinity;
  pcStarted(prompt: PCPrompt) { this.pcPrompt = prompt; }

  designatedPC(action: "확인" | "등록") {
    // Electron reports the same navigation on more than one event. A later
    // registration, verification or explicit retry is a separate operation.
    if (this.pcBusy || (action === this.pcAction && performance.now() - this.pcFinished < 1500))
      return false;
    this.pcBusy = true;
    this.pcAction = action;
    this.pcPrompt = undefined;
    return true;
  }
  finishPC() {
    this.pcBusy = false;
    this.pcFinished = performance.now();
  }
  private requested?: number;
  private helper = false;
  private spawned?: number;
  private failed = false;
  private detected?: number;
  private comparison?: string;

  constructor(private readonly game: KakaoGameId) {}

  checkPage() {
    if (this.received === undefined) this.page = performance.now();
  }

  invalidEncoding() {
    this.rejected = "인코딩 오류";
  }

  receive(hasToken: boolean, hasUserCode: boolean) {
    if (!hasToken || !hasUserCode) {
      this.rejected = hasToken
        ? "사용자 코드 누락"
        : hasUserCode
          ? "토큰 누락"
          : "두 항목 누락";
      return;
    }
    // A failed local preparation can be retried before a new click. Keep
    // durations and outcomes for the latest complete payload only.
    this.receipts++;
    this.requested = this.spawned = this.detected = undefined;
    this.failed = false;
    this.longest = undefined;
    this.comparison = undefined;
    this.received = performance.now();
    this.stepStart = this.received;
    this.wallTime = Date.now();
  }

  // Only the longest completed local preparation step is useful after launch.
  // A failure in the current step is reported separately by LaunchPreparation.
  stepFinished(step: Step) {
    if (this.stepStart === undefined || this.requested !== undefined) return;
    const now = performance.now();
    const ms = Math.round(now - this.stepStart);
    this.stepStart = now;
    if (ms >= 500 && ms > (this.longest?.ms ?? 0)) this.longest = { step, ms };
  }

  duplicate() {
    if (this.received !== undefined) this.duplicates++;
  }

  request(helper: boolean) {
    this.helper = helper;
    this.requested = performance.now();
  }

  spawnFailed() {
    this.failed = true;
  }

  spawnConfirmed(token: string) {
    this.spawned = performance.now();
    this.comparison = comparePrevious(this.game, token);
  }

  clientDetected() {
    if (this.requested !== undefined && !this.failed)
      this.detected ??= performance.now();
  }

  summary(kst: (ms: number) => string) {
    const title = (this.pcAction
      ? "[지정 PC] " + this.pcAction + " 요청 감지 · 공식 스타터 " +
        (this.pcPrompt ? "실행 확인 · " + pcPrompts[this.pcPrompt] + " · 인증 결과 미확인" : "실행 미확인") + "\n"
      : "") + "[카카오 인증 정보 전달] ";
    if (this.received === undefined) {
      const page = this.page === undefined ? "" : "실행 확인 페이지 감지 · ";
      return [
        title + page + (this.rejected ?? "수신 미확인") + " · 실행 요청 없음",
        ...this.login.lines(),
      ].join("\n");
    }
    const timings = [
      "게임 시작 클릭→수신 " + elapsed(this.click, this.received),
    ];
    if (this.page !== undefined)
      timings.push(
        "실행 확인 페이지→수신 " + elapsed(this.page, this.received),
      );
    if (this.requested !== undefined) {
      timings.push(
        "수신→실행 파일 호출 " + elapsed(this.received, this.requested),
      );
      const target = this.helper ? "도우미(start.exe)" : "게임 실행 파일";
      timings.push(
        target +
          (this.failed
            ? " 시작 실패"
            : this.spawned === undefined
              ? " 시작 미확인"
              : " 시작 " + elapsed(this.requested, this.spawned)),
      );
      if (!this.failed)
        timings.push(
          this.detected === undefined
            ? "게임 감지 미확인"
            : "호출→첫 게임 프로세스 감지 " +
                elapsed(this.requested, this.detected),
        );
    } else timings.push("실행 요청 없음");
    return [
      title +
        kst(this.wallTime) +
        " KST 수신 · 필수 항목 확인 " +
        this.receipts +
        "회 · 서버 발급 시각 및 유효성 미확인",
      timings.join(" · "),
      ...this.login.lines(),
      [
        this.longest &&
          "가장 긴 준비 단계 " +
            this.longest.step +
            " " +
            this.longest.ms +
            "ms",
        this.comparison &&
          "직전 전달 토큰과 비교(같은 런처·게임) " + this.comparison,
        this.rejected && "앞선 수신 오류 · " + this.rejected,
        this.duplicates && "추가 호출 무시 " + this.duplicates + "회",
      ]
        .filter(Boolean)
        .join(" · "),
    ]
      .filter(Boolean)
      .join("\n");
  }
}
