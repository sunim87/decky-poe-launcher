import {
  isKakaoLauncherUrl,
  isKakaoMemberUrl,
  isKakaoPoeHomeUrl,
  isKakaoSecurityCenterUrl,
} from "../../shared/kakao-url-policy";

import type { Step } from "./launch-preparation";
import type { WebContents } from "electron";

// Never keep the handler name supplied by a renderer, URL or DOM content.
const pages = new Map<string, [Step, string]>([
  ["PoeMainHandler", ["카카오 시작 버튼 처리", "홈"]],
  ["Poe2MainHandler", ["카카오 시작 버튼 처리", "홈"]],
  ["DaumLoginHandler", ["카카오 로그인", "다음 로그인"]],
  ["KakaoLoginHandler", ["카카오 로그인", "카카오 로그인"]],
  ["KakaoQRLoginHandler", ["카카오 로그인", "QR 로그인"]],
  ["KakaoSimpleLoginHandler", ["카카오 로그인", "간편 로그인"]],
  ["KakaoGamesMemberLoginHandler", ["카카오 로그인", "게임 회원 로그인"]],
  ["KakaoGamesAgreementHandler", ["카카오 동의 확인", "약관 동의"]],
  ["KakaoAuthHandler", ["카카오 동의 확인", "인증 동의"]],
  ["SecurityCenterHandler", ["카카오 본인 인증", "지정 PC 확인"]],
  ["DaumMemberCertHandler", ["카카오 본인 인증", "본인 인증"]],
  ["KCBAuthHandler", ["카카오 본인 인증", "본인 인증"]],
  ["KCBCardAuthHandler", ["카카오 본인 인증", "카드 인증"]],
  ["LauncherCheckHandler", ["카카오 실행 요청 확인", "실행 요청 확인"]],
  ["LauncherCompletionHandler", ["카카오 실행 완료 페이지", "완료 페이지"]],
  ["StarterInstallPopupHandler", ["스타터 설치 안내", "스타터 설치 안내"]],
]);

export function loginPage(handler?: string) {
  if (typeof handler === "string" && handler.length <= 64)
    return pages.get(handler);
}

function locationLabel(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    if (isKakaoLauncherUrl(url)) return "실행 요청";
    if (isKakaoPoeHomeUrl(url)) return "게임 홈페이지";
    if (isKakaoSecurityCenterUrl(url)) return "보안센터";
    if (isKakaoMemberUrl(url)) return "게임 회원";
    if (url.hostname === "accounts.kakao.com") return "카카오 로그인";
    if (url.hostname === "kauth.kakao.com") return "인증 동의";
    if (url.hostname === "logins.daum.net") return "다음 로그인";
    return "기타 인증 창";
  } catch {
    return;
  }
}

type Observation = { name: string; at: number; count: number };
type AccountEvent =
  | "확인 요청"
  | "계정 표시 확인"
  | "로그인 필요"
  | "응답 시간 초과"
  | "확인 페이지 열기 실패"
  | "수동 로그인 요청"
  | "로그아웃 요청";

// Keep only a fixed event name and time. The ID, cookies and redirect never
// cross this boundary. Freeze this observation at click, before later checks.
let lastCheck: { event: AccountEvent; at: number } | undefined;
export function markAccount(event: AccountEvent) {
  lastCheck = { event, at: performance.now() };
}
export function accountSummary(at = performance.now()) {
  if (!lastCheck || lastCheck.at > at) return "";
  return (
    lastCheck.event + " (" + Math.floor((at - lastCheck.at) / 1000) + "초 전)"
  );
}
const networkCode =
  /^(?:net::)?ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|TIMED_OUT|CONNECTION_(?:FAILED|CLOSED|RESET|REFUSED|TIMED_OUT|ABORTED)|TOO_MANY_REDIRECTS|CERT_(?:DATE_INVALID|AUTHORITY_INVALID|COMMON_NAME_INVALID)|SSL_PROTOCOL_ERROR|BLOCKED_BY_CLIENT|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)$/;

// Only per-click summaries. Format the bounded history on report preview.
export class KakaoLoginTrace {
  private readonly account: string;
  private requiredAt?: number;
  private readonly steps: Observation[] = [];
  private readonly failures: Observation[] = [];
  private omitted = false;
  constructor(private readonly start: number) {
    this.account = accountSummary(start);
  }

  loginRequired() {
    this.requiredAt ??= performance.now() - this.start;
  }

  page(handler?: string) {
    const name = loginPage(handler)?.[1];
    if (!name) return;
    const last = this.steps.at(-1);
    if (last?.name === name) {
      last.count++;
      return;
    }
    if (this.steps.length >= 8) {
      this.steps.shift();
      this.omitted = true;
    }
    this.steps.push({ name, at: performance.now() - this.start, count: 1 });
  }

  issue(kind: "http" | "network", raw: string, code: number, reason = "") {
    if (!Number.isInteger(code)) return;
    // ERR_ABORTED also occurs during successful redirects into the client.
    if (
      kind === "http"
        ? code < 400 || code > 599
        : code >= 0 || code === -3 || code < -9999
    )
      return;
    const target = locationLabel(raw);
    if (!target) return;
    const net = networkCode.test(reason) ? reason : "네트워크 오류";
    const name =
      target +
      " " +
      (kind === "http" ? "HTTP " + code : net + " (" + code + ")");
    const i = this.failures.findIndex((f) => f.name === name);
    const count = i < 0 ? 1 : this.failures.splice(i, 1)[0].count + 1;
    this.failures.push({ name, at: performance.now() - this.start, count });
    if (this.failures.length > 3) this.failures.shift();
  }

  lines() {
    const label = ({ name, at, count }: Observation) =>
      "+" +
      (at / 1000).toFixed(1) +
      "초 " +
      name +
      (count > 1 ? " (" + count + "회)" : "");
    const lines: string[] = [];
    if (this.account || this.requiredAt !== undefined) {
      const status = this.account || "사전 확인 기록 없음";
      const required =
        this.requiredAt === undefined
          ? ""
          : " · +" +
            (this.requiredAt / 1000).toFixed(1) +
            "초 시작 페이지에서 로그인 요구";
      lines.push("[계정 확인 · 클릭 기준] " + status + required);
    }
    if (this.steps.length)
      lines.push(
        "[카카오 화면 · 클릭 기준] " +
          (this.omitted ? "… → " : "") +
          this.steps.map(label).join(" → "),
      );
    if (this.failures.length)
      lines.push(
        "[카카오 웹 오류 · 마지막 발생] " +
          this.failures.map(label).join(" / "),
      );
    return lines;
  }
}

// Resolve ownership at event time so stale, background, and post-launch
// windows cannot contaminate the next login.
export function trackLoginLoads(
  wc: WebContents,
  current: () => KakaoLoginTrace | undefined,
) {
  wc.on("did-navigate", (_event, url, status) => {
    if (status >= 400) current()?.issue("http", url, status);
  });
  wc.on("did-fail-load", (_event, code, description, url, mainFrame) => {
    if (mainFrame) current()?.issue("network", url, code, description);
  });
}
