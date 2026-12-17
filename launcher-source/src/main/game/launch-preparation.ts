import { isConnectionDetail } from "./connection-summary";

// Only retain recognised diagnostic text. Electron errors may include the
// complete URL, and spawn errors may carry all the Kakao arguments.
const codes =
  /\b(?:KAKAO_(?:START_BUTTON_TIMEOUT|AUTOMATION_HANDLER_FAILURE|AUTOMATION_FAILURE)|URL_LOAD_FAILED|SPAWN_FAILED|(?:net::)?ERR_(?:ABORTED|FAILED|INVALID_URL|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_(?:CLOSED|RESET|REFUSED|ABORTED|TIMED_OUT|FAILED)|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_PROTOCOL_ERROR|CERT_(?:AUTHORITY_INVALID|DATE_INVALID|COMMON_NAME_INVALID)|TOO_MANY_REDIRECTS|BLOCKED_BY_CLIENT|HTTP_RESPONSE_CODE_FAILURE|INVALID_ARG_TYPE|FILE_NOT_FOUND)|(?:getaddrinfo )?E(?:NOTFOUND|AI_AGAIN|CONNRESET|CONNREFUSED|CONNABORTED|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE|ACCES|PERM|ROFS|NOSPC|DQUOT|BUSY|IO|INVAL|NOENT|ISDIR|NOTDIR|XIST|MFILE|NFILE|XDEV))\b(?: \(-\d{1,4}\))?/g;
const messages = [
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

export function safeLaunchError(error: unknown): string {
  try {
    const e = error as NodeJS.ErrnoException | undefined;
    const code = typeof e?.code === "string" ? e.code.slice(0, 80) : "";
    const message = typeof error === "string" ? error : e?.message;
    let text = typeof message === "string" ? message.slice(0, 4096) : "";
    if (isConnectionDetail(text)) return "";
    if (text.includes("Missing token/userCode in starter payload"))
      return "카카오 실행 인증 정보 누락";
    // Never treat credential values, URL parameters or command arguments
    // (including separate lines of a serialised spawn error) as errors.
    text = text
      .split(/"(?:spawnargs|env|headers|config|args)"\s*:|--kakao\b/i, 1)[0]
      .replace(/(?:https?|kakaogamesstarter|daumgamestarter)(?::|%3a)\S*/gi, "")
      .replace(
        /(?:password|token|cookie|authorization|usercode|sessionid|secret|api[_-]?key)["']?\s*[:=][^\r\n]*/gi,
        "",
      );
    const facts = new Set<string>();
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

type Step =
  | "카카오 실행 창 생성"
  | "카카오 페이지 초기화"
  | "카카오 시작 페이지"
  | "사용자 입력 대기"
  | "서비스 점검 확인"
  | "서비스 점검 중"
  | "카카오 실행 자동화"
  | "카카오 시작 버튼 처리"
  | "카카오 실행 요청 확인"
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

// Only the known handler names identify a page. Never store a name, URL
// or the page's account/session data supplied by the renderer.
function webStep(handler?: string): Step | undefined {
  if (!handler || typeof handler !== "string" || handler.length > 64) return;
  if (/^Poe2?MainHandler$/.test(handler)) return "카카오 시작 버튼 처리";
  if (/^(?:Daum|Kakao(?:QR|Simple|GamesMember)?)LoginHandler$/.test(handler))
    return "카카오 로그인";
  if (/^Kakao(?:GamesAgreement|Auth)Handler$/.test(handler))
    return "카카오 동의 확인";
  if (
    /^(?:SecurityCenter|DaumMemberCert|KCB(?:Card)?Auth)Handler$/.test(handler)
  )
    return "카카오 본인 인증";
  if (handler === "LauncherCheckHandler") return "카카오 실행 요청 확인";
}

// Owned by one click, not a global event stream. No URLs, Errors, windows,
// retry queues, timers or process observers are retained here.
export class LaunchPreparation {
  private previous?: Step;
  private page?: Step;
  private detail = "";
  private state = "마지막 단계";
  private finished = false;
  time = Date.now();

  constructor(private step: Step) {}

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
    if (step !== this.step) this.previous = this.step;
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
    const page = webStep(handler);
    if (!page || this.finished || this.state === "실패") return;
    this.page = page;
    this.enter(page);
  }

  automationFailure(handler: string | undefined, code: string, error: Error) {
    const page =
      code === "KAKAO_START_BUTTON_TIMEOUT"
        ? "카카오 게임 시작 버튼 대기"
        : webStep(handler);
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
