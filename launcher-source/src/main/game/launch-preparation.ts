import { isConnectionDetail } from "./connection-summary";
import { loginPage } from "./kakao-login";

import type { KakaoHandoff } from "./kakao-handoff";

// Only retain recognised diagnostic text. Electron errors may include the
// complete URL, and spawn errors may carry all the Kakao arguments.
const codes =
  /\b(?:KAKAO_(?:START_BUTTON_TIMEOUT|AUTOMATION_HANDLER_FAILURE|AUTOMATION_FAILURE)|URL_LOAD_FAILED|SPAWN_FAILED|(?:net::)?ERR_(?:ABORTED|FAILED|INVALID_URL|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_(?:CLOSED|RESET|REFUSED|ABORTED|TIMED_OUT|FAILED)|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_PROTOCOL_ERROR|CERT_(?:AUTHORITY_INVALID|DATE_INVALID|COMMON_NAME_INVALID)|TOO_MANY_REDIRECTS|BLOCKED_BY_CLIENT|HTTP_RESPONSE_CODE_FAILURE|INVALID_ARG_TYPE|FILE_NOT_FOUND)|(?:getaddrinfo )?E(?:NOTFOUND|AI_AGAIN|CONNRESET|CONNREFUSED|CONNABORTED|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE|ACCES|PERM|ROFS|NOSPC|DQUOT|BUSY|IO|INVAL|NOENT|ISDIR|NOTDIR|XIST|MFILE|NFILE|XDEV))\b(?: \(-\d{1,4}\))?/g;
const messages = [
  /검사 중 설치 경로가 변경되었습니다\. 다시 확인해 주세요|Install path changed during discovery/,
  /POE[12]에 등록된 폴더입니다\. POE1과 POE2의 설치 폴더를 따로 지정해 주세요/,
  /\[Account\] (?:Validation timed out|Failed to load validation URL|Error running validation)|App context not ready|AppContext not initialized|Install path not found|Failed during initial game version scan|Failed to load launcher UI|Launcher UI recovery failed|Failed to unload URL|Failed to show alert in target window|Automation window closed/i,
  /Game launch preparation failed|FSR preparation failed|Install status refresh failed|Error during InstallLocation synchronization|Error in Handler (?:StartPoe[12]KakaoHandler|StartPoeGggHandler)/i,
  /timed out while waiting for the Kakao game start button|Kakao start page did not hand off to the game|Process timed out|Invalid starter URL encoding|No known game executable found|Could not resolve game installation path/i,
  /Cannot read properties of (?:undefined|null)|Object has been destroyed|window creation failed|Failed to (?:load image|create tray icon|connect|spawn|load|fetch)|(?:network|request|connection) (?:error|failed|timed out)|socket hang up|Request failed with status code [1-5]\d\d/i,
  /no such file or directory|permission denied|operation not permitted|read-only file system|no space left on device|access denied|sharing violation|resource busy or locked|Failed writing received data|Failure writing output to destination/i,
  /(?:mako-render|lsfg-vk)의 version = 2 설정이 필요합니다|(?:프레임 생성 설정|게임 실행 스크립트)의 Proton 경로를 확인하지 못했습니다|프레임 생성 설정을 위한 리눅스 홈을 찾지 못했습니다|게임 작업 폴더의 Linux 경로를 확인하지 못했습니다|Proton 실행 파일을 찾지 못했습니다|게임 실행 파일을 찾을 수 없습니다/,
  /그래픽 설정 변경이 진행 중입니다|게임을 종료한 뒤 그래픽 설정을 변경해 주세요|기존 Decky OptiScaler 설치를 먼저 제거해 주세요|FSR Lite는 스팀덱에서만 지원합니다/,
  /FSR 설치 파일 검증 실패|FSR (?:복원 정보를|설치 파일 목록을|파일을|폴더를) 확인해 주세요|FSR 원본 복원 실패|잘못된 FSR 파일 이름|설치 파일 다운로드가 완료되지 않았습니다/,
  /저장 공간이 부족합니다|쓰기 권한과 드라이브의 읽기 전용 상태를 확인해 주세요|다른 게임이나 패처가 파일을 사용 중인지 확인해 주세요|저장 장치 연결과 파일 상태를 확인해 주세요/,
  /\b(?:TypeError|ReferenceError|RangeError|SyntaxError|UnhandledPromiseRejection|uncaughtException|unhandledRejection)\b/,
  /\b(?:(?:error(?: code)?|status|HTTP)[ :=#]{1,4}(?:0x[\da-f]{8}|-?\d{1,5}))\b/i,
  /\b(?:PathOfExile(?:2)?(?:_x64)?(?:_KG)?\.exe|Content\.ggpk|(?:D3D12Core|dxgi|OptiScaler|amd_fidelityfx_upscaler)\.dll|OptiScaler\.ini|production_Config\.ini|(?:main|preload)\.js:\d{1,7}:\d{1,7})\b/i,
];

// Keep only complete technical clauses, including a second clause after an
// account name. Never reuse the intervening free text, even for short IDs.
const loginSignal =
  /log[ -]?in|sign[ -]?in|authenticat|인증|로그인|세션|KOE\d{3}|session (?:has )?(?:expired|timed out|is invalid)|invalid credentials/i;
const loginClause = new RegExp(
  [
    /\b(?:Kakao |Daum )?(?:login|sign[- ]in|authentication|authorization|verification)(?: request| session| server| ticket)? (?:has )?(?:failed|failure|error|denied|expired|timed out|is required|was rejected|is invalid)\b/,
    /\b(?:invalid|expired|missing) (?:login |session |authentication )?(?:credentials|ticket|token|session)\b/,
    /\b(?:session|ticket|token) (?:has )?(?:expired|timed out|is invalid)\b/,
    /\b(?:(?:failed|unable) to (?:authenticate|log in|sign in)|too many (?:requests|login attempts)|access denied|unauthorized|forbidden|service unavailable|bad gateway|gateway timeout)\b/,
    /\b(?:HTTP(?:\/[12](?:\.[01])?)? [45]\d\d|KOE\d{3}|(?:net::)?ERR_(?:NAME_NOT_RESOLVED|CONNECTION_(?:CLOSED|RESET|FAILED|REFUSED|TIMED_OUT)|TIMED_OUT|INTERNET_DISCONNECTED|TOO_MANY_REDIRECTS)|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/,
    /(?:카카오 |다음 )?(?:로그인(?: 세션)?|본인 인증|인증(?: 요청| 정보| 토큰)?|세션|접속|지정 PC 인증)(?:이|가|에| 시간이)? (?:오류|실패(?:했습니다|하였습니다)?|만료(?:되었습니다|됐습니다)?|거부(?:되었습니다)?|유효하지 않습니다|필요합니다|시간 초과|초과되었습니다|할 수 없습니다)|다른 위치에서 로그인/,
  ]
    .map((p) => p.source)
    .join("|"),
  "gi",
);

export function loginErrorExcerpt(raw: string) {
  const input = raw.slice(0, 4096);
  if (!loginSignal.test(input)) return "";
  if (/@From|@To|\b(?:chat|whisper|party|guild)\b|채팅|귓속말/i.test(input))
    return "";
  const text = input
    .split(
      /--kakao\b|kakaogamesstarter|daumgamestarter|\.exe(?:\||%7c)|spawnargs|bearer\b|"(?:env|headers|config|args)"\s*:|(?:cookie|authorization|password|passwd|비밀번호|암호)["']?\s*[:=]/i,
      1,
    )[0]
    .replace(/\S+/g, (word) =>
      /@|https?(?::\/\/|%3a%2f%2f)/i.test(word) ? "[…]" : word,
    )
    .replace(
      /(?:token|account|user(?:[_ -]?(?:id|code|name))?|session(?:[_ -]?id)?|key|secret|계정|토큰|닉네임|사용자 코드|인증 정보)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^,;\s]*)/gi,
      "[…]",
    )
    .replace(/[ \t]+/g, " ");
  if (!loginSignal.test(text)) return "";
  const clauses: string[] = [];
  let end = 0;
  for (const m of text.matchAll(loginClause)) {
    if (end && /[^\s,.;:()·-]/.test(text.slice(end, m.index)))
      clauses.push("[…]");
    clauses.push(m[0]);
    end = m.index + m[0].length;
    if (clauses.length >= 5) break;
  }
  if (!end) return "";
  if (/[^\s,.;:()·-]/.test(text.slice(end)) || raw.length > 4096)
    clauses.push("[…]");
  return clauses.join(" ").slice(0, 160);
}

export function safeLaunchError(error: unknown): string {
  try {
    const e = error as NodeJS.ErrnoException | undefined;
    const code = typeof e?.code === "string" ? e.code.slice(0, 80) : "";
    const message = typeof error === "string" ? error : e?.message;
    let text = typeof message === "string" ? message.slice(0, 4096) : "";
    if (isConnectionDetail(text)) return "";
    if (
      text.includes("Missing token/userCode in starter payload") ||
      text.includes("카카오 실행 인증 정보 누락")
    )
      return "카카오 실행 인증 정보 누락";
    const login = loginErrorExcerpt(text);
    // Never treat credential values, URL parameters or command arguments
    // (including separate lines of a serialised spawn error) as errors.
    text = text
      .split(
        /"(?:spawnargs|env|headers|config|args)"\s*:|--kakao\b|\.exe(?:\||%7c)/i,
        1,
      )[0]
      .replace(/(?:https?|kakaogamesstarter|daumgamestarter)(?::|%3a)\S*/gi, "")
      .replace(
        /(?:password|token|cookie|authorization|user[_ -]?code|session[_ -]?id|secret|api[_-]?key|토큰|인증\s*정보|사용자\s*코드)["']?\s*[:=][^\r\n]*/gi,
        "",
      );
    const facts = new Set<string>();
    if (login) facts.add(login);
    if (
      (e?.errno === -3 || (error as { code?: unknown })?.code === -3) &&
      !text.includes("ERR_ABORTED")
    )
      facts.add("ERR_ABORTED (-3)");
    for (const match of (text + " " + code).match(codes) ?? []) {
      if (facts.size >= 3) break;
      if (![...facts].some((s) => s.includes(match))) facts.add(match);
    }
    const name =
      error instanceof Error && typeof error.name === "string"
        ? error.name.slice(0, 40)
        : "";
    for (const pattern of messages) {
      const match = pattern.exec(text)?.[0] ?? pattern.exec(name)?.[0];
      if (match && ![...facts].some((s) => s.includes(match))) facts.add(match);
    }
    return [...facts].join(" · ").slice(0, 180);
  } catch {
    // A malformed thrown object must not interfere with normal error handling.
    return "";
  }
}

export type Step =
  | "카카오 실행 창 생성"
  | "카카오 페이지 초기화"
  | "카카오 시작 페이지"
  | "사용자 입력 대기"
  | "서비스 점검 확인"
  | "서비스 점검 중"
  | "카카오 실행 자동화"
  | "카카오 시작 버튼 처리"
  | "카카오 실행 요청 확인"
  | "카카오 실행 완료 페이지"
  | "스타터 설치 안내"
  | "카카오 게임 시작 버튼 대기"
  | "카카오 실행 정보 확인"
  | "카카오 로그인"
  | "카카오 동의 확인"
  | "카카오 본인 인증"
  | "설치 경로 조회"
  | "공식 설치 프로그램 시작"
  | "게임 파일 확인"
  | "패치 저장소 검사"
  | "사운드 설정"
  | "DirectX 12 설정"
  | "OptiScaler·FSR 설정"
  | "패치 분리 확인"
  | "프레임 생성 설정"
  | "실행 도우미 준비"
  | "그래픽 캐시 확인"
  | "게임 프로세스 시작";

// Owned by one click, not a global event stream. No URLs, Errors, windows,
// retry queues, timers or process observers are retained here.
export class LaunchPreparation {
  private previous?: Step;
  private page?: Step;
  private detail = "";
  private state = "마지막 단계";
  private finished = false;
  time = Date.now();

  constructor(
    private step: Step,
    readonly kakao?: KakaoHandoff,
  ) {}

  get hasDetail() {
    return this.detail !== "";
  }

  enter(step: Step) {
    if (this.finished) return;
    // DOMContentLoaded can report progress before loadURL resolves.
    if (
      this.state === "실패" &&
      (step === "서비스 점검 확인" || step === "카카오 실행 자동화")
    )
      return;
    if (step === "카카오 실행 자동화" && this.page) step = this.page;
    if (step === "카카오 시작 페이지") this.page = undefined;
    if (step !== this.step) {
      this.kakao?.stepFinished(this.step);
      this.previous = this.step;
    }
    this.step = step;
    this.time = Date.now();
    this.detail = "";
    this.state = "마지막 단계";
  }

  problem(error: unknown, code?: string, recoverable = false) {
    if (this.finished || (recoverable && this.state === "실패")) return;
    this.time = Date.now();
    this.state = recoverable ? "지연·중단 가능" : "실패";
    this.detail =
      [...new Set([safeLaunchError(code), safeLaunchError(error)])]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 200) || "상세 사유 미확인";
  }

  pageHandled(handler?: string) {
    const page = loginPage(handler)?.[0];
    if (!page || this.finished || this.state === "실패") return;
    this.kakao?.login.page(handler);
    if (handler === "LauncherCheckHandler") this.kakao?.checkPage();
    this.page = page;
    this.enter(page);
  }

  automationFailure(handler: string | undefined, code: string, error: Error) {
    const page =
      code === "KAKAO_START_BUTTON_TIMEOUT"
        ? "카카오 게임 시작 버튼 대기"
        : loginPage(handler)?.[0];
    if (page) this.enter(page);
    this.problem(error, code);
  }

  done() {
    this.finished = true;
    this.detail = "";
  }

  summary() {
    if (this.finished) return "";
    return (
      this.state +
      " · " +
      (this.previous ? this.previous + " → " : "") +
      this.step +
      (this.detail ? "\n! " + this.detail : "")
    );
  }
}
