// @vitest-environment node
import { it, expect } from "vitest";

import {
  connectionSummary,
  isConnectionDetail,
} from "../game/connection-summary";

const line = (tick: number, message: string) =>
  "2026/12/14 16:31:16 " +
  tick +
  " 4f3e48c6 [INFO Client 1004] " +
  message +
  "\r\n";
const login = line(8326993, "Connected to dal.login.pathofexile2.com in 7ms.");
const drop = line(8327929, "Abnormal disconnect: private-text");
const details = line(8331107, "Got Instance Details from login server");
const instance = line(8331207, "Connect time to instance server was 179ms");
const parse = (s: string) => connectionSummary(s).join("\n");
it("summarizes three disconnects without sending server or message", () => {
  const s = parse((login + drop).repeat(3));
  expect(s).toContain("해제 3회");
  expect(s).toContain("936ms");
  expect(s).toContain("다시 시작");
  expect(s).not.toMatch(/dal|private-text|1004/);
});
it("keeps one disconnect before instance details in a mixed session", () => {
  const report = parse(
    login + drop + login + details + instance + line(8331900, "Abnormal disconnect: Login failed"),
  );
  expect(report).toContain("비정상 접속 해제 2회");
  expect(report).toContain("인스턴스 정보 수신 전 해제 1회 · 연결 후 936ms");
  expect(report).toContain("인스턴스 연결 후");
});
it("keeps the disconnect count when a clock goes backwards without inventing a delay", () => {
  const report = parse(login + line(3, "Abnormal disconnect: Login failed"));
  expect(report).toContain("인스턴스 정보 수신 전 해제 1회");
  expect(report).not.toMatch(/Infinity|연결부터 \d+ms|연결 후 \d+ms|-\d+ms/);
});
it.each([
  "An unexpected disconnection occurred.",
  "Failed to connect to instance",
  "Your authentication for instance transfer was invalid.",
  "The operation timed out.",
  "The game server lost contact with the realm.",
  "Login failed: Invalid authentication token.",
  "This operation requires the account to be logged in.",
  "서버 접속이 예기치 못하게 해제되었습니다.",
  "인스턴스 서버에 연결할 수 없습니다.",
  "로그인 세션이 만료되었습니다.",
  "로그인 서버와의 연결이 예기치 않게 종료되었습니다.",
  "접속에 실패하였습니다.",
])(
  "keeps the diagnostic wording and masks trailing details for %s",
  (reason) => {
    const event = line(8327193, "Abnormal disconnect: " + reason);
    const s = parse(login + event);
    expect(s).toContain("해제 사유 16:31:16 · " + reason);
    expect(s).toContain("로그인 서버 연결부터 200ms");
    const extra =
      event.trimEnd() +
      " Alice 홍길동 192.0.2.10:2311 [2001:db8::2] alice@example.com --kakao userToken C:/Users/Alice";
    expect(parse(login + extra)).toBe(s.replace(reason, reason + " […]"));
  },
);
it("shows recent reasons newest first and groups adjacent repeats even after recovery", () => {
  const reason = (text: string) =>
    login + line(8327193, "Abnormal disconnect: " + text);
  const s = parse(
    reason("The operation timed out.") +
      reason("Authentication failed") +
      reason("Connection reset by peer") +
      reason("Failed to connect to instance").repeat(3) +
      login +
      details +
      instance,
  );
  expect(s).toContain("비정상 접속 해제 6회");
  expect(s).toContain("재접속 확인");
  expect(s.split("\n").filter((x) => x.startsWith("해제 사유 "))).toEqual([
    "해제 사유 16:31:16 · Failed to connect to instance (3회)",
    "해제 사유 16:31:16 · Connection reset by peer",
    "해제 사유 16:31:16 · Authentication failed",
  ]);
});
it("does not copy unknown reasons, untrusted chat, or a different process's disconnect", () => {
  const s = parse(
    login +
      line(8327193, "Abnormal disconnect:") +
      line(8327200, "Abnormal disconnect: StarFox 홍길동 password=secret") +
      line(8327210, "Abnormal disconnect: Access deniedUser \u202Eprivate") +
      line(8327220, "Abnormal disconnect: Invalid token").replace(
        "Client 1004",
        "Client 7777",
      ) +
      line(
        8327230,
        "#Player: Abnormal disconnect: Failed to connect to instance",
      ),
  );
  expect(s).toContain("비정상 접속 해제 3회");
  expect(s).toContain("로그에 사유 없음");
  expect(s).toContain("[…] (미인식 사유)");
  expect(s).not.toMatch(
    /StarFox|홍길동|password|secret|denied|private|token|Player|Failed/,
  );
});
it("distinguishes a login connection from instance entry", () => {
  expect(parse(login)).toContain("인스턴스 연결 미확인");
  expect(parse(login + details)).toContain("정보 수신");
  expect(parse(login + details)).not.toContain("재접속 확인");
});

it.each([
  "Session expired.",
  "Your session is invalid.",
  "The operation requires the account to be logged in.",
  "로그인 서버 접속에 실패하였습니다.",
  "연결에 실패하였습니다.",
])(
  "keeps a standalone login cause without the adjacent identity (%s)",
  (message) => {
    const row = line(112, message + " 계정=PrivateName");
    expect(isConnectionDetail(row)).toBe(true);
    const summary = parse(login + row);
    expect(summary).toContain("접속 단서 16:31:16 · " + message + " […]");
    expect(summary).not.toContain("PrivateName");
  },
);
it("recognizes recovery without recommending restart", () => {
  const s = parse(login + drop + login + details + instance);
  expect(s).toContain("재접속 확인");
  expect(s).not.toContain("다시 시작");
});
it("recognizes POE1 and an in-game disconnect", () => {
  const s = parse(
    login.replace("dal.login.pathofexile2", "seo.login.pathofexile") +
      details +
      instance +
      line(8331500, "Abnormal disconnect: test"),
  );
  expect(s).toContain("마지막 7ms");
  expect(s).toContain("인스턴스 연결 후");
});
it("does not invent timing for partial logs or parse chat", () => {
  expect(parse(drop)).toContain("단계 미확인");
  expect(parse(line(1, "#username: Abnormal disconnect: test"))).toBe("");
  expect(parse("")).toBe("");
});

const request = (tick: number) =>
  line(tick, "Async connecting to seo.login.pathofexile2.com:21276");
const connected = (tick: number, ms: number) =>
  line(tick, "Connected to seo.login.pathofexile2.com in " + ms + "ms.");
const disconnected = (tick: number, reason: string) =>
  line(tick, "Abnormal disconnect: " + reason);

it("summarizes the affected login stage and all repeated causes, without mixing instance drops into login timing", () => {
  const s = parse(
    request(1) +
      connected(10, 9) +
      disconnected(137, "Login failed") +
      request(200) +
      connected(205, 5) +
      disconnected(400, "Connection reset by peer") +
      request(500) +
      connected(506, 6) +
      disconnected(650, "Login failed") +
      request(800) +
      connected(807, 7) +
      details +
      instance +
      disconnected(8332500, "Connection reset by peer"),
  );
  expect(s).toContain("로그인 서버 연결 4회 · 마지막 7ms · 범위 5~9ms");
  expect(s).toContain("인스턴스 정보 수신 전 해제 3회 · 연결 후 127~195ms");
  expect(s).toContain("인스턴스 연결 후");
  expect(s).toContain("Login failed (2회)");
  expect(s).toContain("Connection reset by peer (2회)");
  expect(s).not.toMatch(/seo|21276|재접속 확인/);
});
it("identifies connection attempts that did not reach the login server and masks address, account and launch data", () => {
  const error = line(
    3,
    "Failed to connect to login server at 192.0.2.8:11234 (socket error 10054)",
  );
  const auth = line(
    4,
    "Login failed for account Alice@example.com: Invalid authentication token. --kakao SecretPwd EACCES",
  );
  const s = parse(request(1) + error + auth + request(7) + error);
  expect(s).toContain("로그인 서버 연결 시도 2회");
  expect(s).toContain("연결 완료 미확인");
  expect(s).toContain(
    "Failed to connect to login server […] · socket error 10054 (2회)",
  );
  expect(s).toContain("Login failed […] · Invalid authentication token. […]");
  expect(s).not.toMatch(
    /Alice|SecretPwd|EACCES|@|192|11234|seo|21276|--kakao|인스턴스 연결 후/,
  );
  for (const msg of [error, auth, request(1), details, instance])
    expect(isConnectionDetail(msg)).toBe(true);
  expect(isConnectionDetail("Login failed")).toBe(false);
});
it("distinguishes the transfer stage and preserves safe text around masked fields in a disconnect", () => {
  const s = parse(
    login +
      details +
      line(8331150, "Connecting to instance server at [2001:db8::9]:7777") +
      disconnected(
        8332000,
        "로그인에 실패했습니다. 계정=홍길동, 세션이 만료되었습니다. 토큰=12345",
      ),
  );
  expect(s).toContain("인스턴스 연결 시도 중");
  expect(s).toContain(
    "로그인에 실패했습니다. […] · 세션이 만료되었습니다. […]",
  );
  expect(s).not.toMatch(/홍길동|12345|db8|7777|재접속 확인/);
});
it("routes tagged network details to the same safe projection and suppresses duplicate healthy counts", () => {
  const auth = line(12, "[Login] This account has been locked. name=Alice");
  expect(isConnectionDetail(auth)).toBe(true);
  const s = parse(request(1) + connected(10, 9) + auth);
  expect(s).toContain("This account has been locked. […]");
  expect(s).not.toMatch(/로그인 서버 연결 시도|name|Alice/);
});
it("keeps response codes in tagged login failures but discards unrecognised payloads and unrelated web traffic", () => {
  const unknown = line(8, "[Auth] MintPrivate HTTP 502");
  expect(isConnectionDetail(unknown)).toBe(true);
  const report = parse(
    request(1) +
      line(3, "HTTP 500") +
      unknown +
      line(10, "[Auth] HTTP 401 Unauthorized for account Cedar"),
  );
  expect(report).toContain("접속 단서 16:31:16 · HTTP 401 Unauthorized […]");
  expect(report).not.toMatch(/MintPrivate|500|502|Cedar|account/);
});

it("keeps a silent retry distinct from a previously established session", () => {
  const s = parse(
    login +
      details +
      instance +
      request(8340000) +
      disconnected(8340001, "Login failed"),
  );
  expect(s).toContain("로그인 서버 연결 시도 중");
  expect(s).toContain("마지막 연결 완료 미확인");
  expect(s).toContain("이전 성공 7ms");
  expect(s).not.toMatch(/로그인 서버 연결부터|재접속 확인|인스턴스 연결 후/);
});
it("does not report a pending login after instance entry without a login timing line", () => {
  const report = parse(request(1) + details + instance);
  expect(report).toContain("인스턴스 연결 179ms");
  expect(report).not.toContain("마지막 연결 완료 미확인");
});
it("keeps the previous latency separate when only the new instance timing is available", () => {
  const report = parse(login + drop + request(8330000) + details + instance);
  expect(report).toContain("이전 성공 7ms");
  expect(report).not.toMatch(/마지막 7ms|마지막 연결 완료 미확인/);
  expect(report).toContain("재접속 확인 · 인스턴스 연결 179ms");
});
it("does not pair failures of one process with a successful login of another", () => {
  const s = parse(
    login +
      drop +
      (request(1) + connected(10, 9) + details + instance).replaceAll(
        "Client 1004",
        "Client 9911",
      ) +
      line(8332500, "Authentication failed: Connection reset by peer"),
  );
  expect(s).toContain("인스턴스 연결 179ms");
  expect(s).not.toMatch(
    /1004|9911|비정상 접속 해제|재접속 확인|Authentication failed/,
  );
});
it("rejects spoofed chat and fields that resemble known error codes", () => {
  const s = parse(
    request(1) +
      line(2, "[Chat] Login failed: HTTP 401") +
      line(3, "#Player: Failed to connect to login server") +
      line(4, "Authentication failed: token=ENOTFOUND password=403") +
      line(5, "Login failed: http://example.org/ECONNRESET") +
      disconnected(6, "Login failed: userCode=10054") +
      disconnected(
        7,
        "Invalid credentials: --kakao ABCD: Invalid authentication token.",
      ),
  );
  expect(s).toContain("Authentication failed");
  expect(s).not.toMatch(
    /Chat|Player|10054|account|ABCD|401|403|ENOTFOUND|ECONNRESET|Invalid authentication token/,
  );
});
it("keeps the connection section bounded under heavy retry traffic", () => {
  const s = parse(
    Array.from(
      { length: 500 },
      (_, n) =>
        request(10 * n) +
        connected(10 * n + 1, n + 1) +
        line(
          10 * n + 2,
          "Authentication failed: Invalid authentication token. " +
            "x".repeat(400),
        ) +
        disconnected(
          10 * n + 3,
          "An unexpected disconnection occurred. An existing connection was forcibly closed by the remote host.",
        ),
    ).join(""),
  );
  expect(s).toContain("비정상 접속 해제 500회");
  expect(s).toContain("(500회)");
  expect(s.length).toBeLessThanOrEqual(650);
});

it("reports context creation separately from delivered frames", async () => {
  const { makoEvidence, optiEvidence } =
    await import("../game/opti-diagnostics");
  expect(makoEvidence("MAKO Renderer: enabled")).toEqual([]);
  expect(makoEvidence("swapchain_image_count_compatibility = true")).toEqual(
    [],
  );
  expect(
    makoEvidence(
      "MAKO Renderer: Game Swapchain Images compatibility active: policy=application-minimum; lifetime=process; generated-headroom=disabled",
    ),
  ).toEqual(["MAKO 스왑체인 호환 모드 활성화 기록 확인"]);
  const info = makoEvidence(
    "MAKO Renderer: mako-fg operation=context-open width=1280 height=800 outputs=2 encoding=sdr",
  );
  expect(info[0]).toContain("1280×800");
  expect(info[0]).toContain("미확인");
  const opt = optiEvidence(
    "[I] FSR.Fsr4ForceEnableInt8: 3\nCreating new fsr31 upscaler",
  );
  expect(opt).toContain("설정값 3");
  expect(opt).toContain("활성 모델 미확인");
});
it("keeps a shared script scoped to the last game", async () => {
  const { beginReportRun, currentScriptRun } =
    await import("../game/report-session");
  await beginReportRun("test-poe1", "POE1", "Kakao");
  expect(currentScriptRun("test-poe1", "POE1", "Kakao")).toBe(true);
  await beginReportRun("test-poe2", "POE2", "Kakao");
  expect(currentScriptRun("test-poe1", "POE1", "Kakao")).toBe(false);
  expect(currentScriptRun("test-poe2", "POE2", "GGG")).toBe(false);
});
