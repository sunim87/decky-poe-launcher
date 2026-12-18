// @vitest-environment node
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import {
  beginLauncherHistory,
  collectReport,
  contextLog,
} from "../game/bug-report";
import {
  KakaoLoginTrace,
  markAccount,
  trackLoginLoads,
} from "../game/kakao-login";
import { loginErrorExcerpt, safeLaunchError } from "../game/launch-preparation";
import { currentKakaoAttempt, watchKakao } from "../game/poe1-navigation";
import { beginReportRun } from "../game/report-session";
import { KakaoNavigation } from "../kakao/navigation";

import type { WebContents } from "electron";

vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/logger", () => ({ getLogHistory: () => [] }));

it("recovers early login evidence from a long session without joining different windows or earlier runs", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poe-login-report-"));
  try {
    const row = (tick: number, message: string) =>
      "2026/12/17 23:23:07 " +
      tick +
      " abcd [INFO Client 23] " +
      message +
      "\n";
    const file = path.join(dir, "logs", "KakaoClient.txt");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(
      file,
      row(800, "Abnormal disconnect: Invalid credentials"),
    );
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.appendFile(
      file,
      row(1000, "Connected to seo.login.pathofexile2.com in 6ms.") +
        row(
          1147,
          "Abnormal disconnect: Authentication failed for account Mint",
        ) +
        row(2000, "No diagnostic text").repeat(6500),
    );
    const preview = () =>
      collectReport("test", { activeGame: "POE2" }, dir, []);
    const early = await preview();
    expect(early).toContain("첫 64KiB");
    expect(early).toContain("로그인 서버 연결부터 147ms");
    expect(early).toContain("Authentication failed […]");
    expect(early).not.toMatch(
      /Mint|Invalid credentials|다시 시작해 주세요|seo\.login/,
    );
    await fs.appendFile(
      file,
      row(92000, "Connect time to instance server was 200ms"),
    );
    const recent = await preview();
    expect(recent).toContain("최근 256KiB");
    expect(recent).toContain("인스턴스 연결 200ms");
    expect(recent).not.toMatch(/재접속 확인|Authentication failed|147ms/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
afterEach(() => {
  currentKakaoAttempt()?.cancel();
  vi.useRealTimers();
});

function start() {
  const attempt = watchKakao("POE2");
  const prep = attempt.preparation;
  beginLauncherHistory("POE2", "Kakao", prep);
  const nav = new KakaoNavigation();
  nav.assign(1, "GAME_START_POE2");
  nav.inherit(1, 2);
  const wc = new EventEmitter();
  trackLoginLoads(
    wc as unknown as WebContents,
    () => nav.page(2)?.preparation.kakao?.login,
  );
  return { attempt, prep, wc, nav };
}

const url =
  "https://accounts.kakao.com/login?user=SensitiveName&token=SecretValue";
it("keeps masked per-click evidence after successful handoff without observing the game", async () => {
  vi.useFakeTimers();
  const { attempt, prep, wc } = start();
  prep.pageHandled("Poe2MainHandler");
  prep.pageHandled("KakaoLoginHandler");
  vi.advanceTimersByTime(1200);
  prep.pageHandled("KakaoQRLoginHandler");
  prep.pageHandled("KakaoQRLoginHandler");
  prep.pageHandled("SecurityCenterHandler");
  prep.pageHandled("SensitiveName");
  wc.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, true);
  wc.emit("did-navigate", {}, url, 401, "SecretValue");
  wc.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, true);
  wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, true);
  wc.emit("did-fail-load", {}, -118, "ERR_TIMED_OUT", url, false);
  wc.emit(
    "did-fail-load",
    {},
    -302,
    "ERR_UNKNOWN_URL_SCHEME",
    "kakaogamesstarter://secret",
    true,
  );
  prep.pageHandled("LauncherCheckHandler");
  prep.kakao!.receive(true, true);
  prep.kakao!.request(true);
  prep.kakao!.spawnConfirmed("SecretValue");
  attempt.confirm();
  wc.emit("did-navigate", {}, url, 403);
  const report = await collectReport("test", { activeGame: "POE2" }, null, []);
  expect(report).toContain(
    "홈 → +0.0초 카카오 로그인 → +1.2초 QR 로그인 (2회)",
  );
  expect(report).toContain("지정 PC 확인");
  expect(report).toContain("실행 요청 확인");
  expect(report).toContain("카카오 로그인 HTTP 401");
  expect(report).toContain("ERR_NAME_NOT_RESOLVED (-105) (2회)");
  expect(report + JSON.stringify(attempt)).not.toMatch(
    /SecretValue|SensitiveName|accounts\.kakao|ERR_ABORTED|ERR_TIMED_OUT|HTTP 403|ERR_UNKNOWN/,
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("does not attach a delayed popup failure to another game, click or account check", async () => {
  const { wc, nav } = start();
  const next = watchKakao("POE1");
  nav.assign(1, "GAME_START_POE1");
  wc.emit("did-navigate", {}, url, 401);
  nav.assign(1, "ACCOUNT_VALIDATION");
  nav.inherit(1, 2);
  wc.emit("did-navigate", {}, url, 403);
  expect(next.preparation.kakao!.login.lines()).toEqual([]);
});

it("bounds redirects and failed navigations and drops arbitrary event descriptions", () => {
  const trace = new KakaoLoginTrace(performance.now());
  for (let i = 0; i < 250; i++) {
    trace.page(i % 2 ? "KakaoLoginHandler" : "KakaoQRLoginHandler");
    trace.issue("http", url, 400 + (i % 100));
  }
  trace.issue("network", url, -2, "SensitiveName");
  const lines = trace.lines();
  expect(lines[0].match(/\+\d+\.\d초/g)).toHaveLength(8);
  expect(lines[1].match(/카카오 로그인/g)).toHaveLength(3);
  expect(lines[1]).toContain("네트워크 오류 (-2)");
  expect(JSON.stringify(trace)).not.toMatch(
    /SensitiveName|SecretValue|accounts.kakao/,
  );
});

it("preserves distinct launcher errors around a hidden account and pins interleaved repeats only once", async () => {
  start();
  const history = Array.from({ length: 100 }, (_, i) => ({
    isError: i % 2 === 0,
    timestamp: 1700000000000 + i * 100,
    content:
      i % 2 === 0
        ? "Kakao login failed for account=SensitiveName" +
          i +
          " HTTP 401 Unauthorized"
        : "카카오 로그인 실패 계정: 비밀이름 세션이 만료되었습니다",
  }));
  const report = await collectReport(
    "test",
    { activeGame: "POE2" },
    null,
    history,
  );
  expect(report).toContain("런처 오류 50건");
  expect(report).toContain(
    "Kakao login failed […] HTTP 401 Unauthorized (50회 · 최초",
  );
  expect(report).toContain(
    "카카오 로그인 실패 […] 세션이 만료되었습니다 (50회 · 최초",
  );
  expect(report.match(/HTTP 401/g)).toHaveLength(1);
  expect(report).not.toMatch(/SensitiveName|비밀이름/);
  expect(report.length).toBeLessThanOrEqual(4096);
});

it("keeps safe login clauses and ignores URL parameters, chat and command payloads", () => {
  expect(
    safeLaunchError("Login failed POE2|live|a.exe|KOE312|ECONNRESET"),
  ).toBe("Login failed […]");
  expect(safeLaunchError("Login failed token=KOE312 HTTP 401")).toBe(
    "Login failed […] HTTP 401",
  );
  expect(
    safeLaunchError("Login failed for Name@example.org HTTP 403 Forbidden"),
  ).toBe("Login failed […] HTTP 403 Forbidden");
  expect(
    loginErrorExcerpt(
      "카카오 로그인에 실패했습니다 https://host/path?token=KOE333 KOE101",
    ),
  ).toBe("카카오 로그인에 실패했습니다 […] KOE101");
  expect(
    loginErrorExcerpt("Login failed --kakao KOE555 example HTTP 401"),
  ).toBe("Login failed");
  expect(
    loginErrorExcerpt('Login failed "headers":{"Authorization":"KOE343"}'),
  ).toBe("Login failed");
  expect(loginErrorExcerpt("https://host/login?msg=KOE333")).toBe("");
  expect(loginErrorExcerpt("@From Name: Login failed KOE101")).toBe("");
  expect(
    contextLog("로그인 사용자 비공개이름\n[ERROR] Failed to load", 300),
  ).not.toContain("비공개이름");
  expect(
    contextLog("[INFO Client 34] #Name: Login failed HTTP 401", 300),
  ).not.toContain("401");
  expect(contextLog("[ERROR] Login failed 계정: 민트 HTTP 403", 300)).toContain(
    "Login failed […] HTTP 403",
  );
});

it("merges equivalent game errors despite different ticks and message hashes", () => {
  const log = [
    "2026/12/17 23:23:01 17201 1234af [WARN Client 82] Failed to create effect graph node",
    "2026/12/17 23:23:02 17252 abcdef [WARN Client 82] Failed to create effect graph node",
  ];
  expect(contextLog(log.join("\n"), 400)).toContain(
    "Failed to create effect graph node (2회)",
  );
});

it("separates a pre-click account check from an in-flow prompt and subsequent validation", async () => {
  vi.useFakeTimers();
  markAccount("계정 표시 확인");
  vi.advanceTimersByTime(3200);
  const { prep } = start();
  vi.advanceTimersByTime(1300);
  prep.kakao!.login.loginRequired();
  vi.advanceTimersByTime(6500);
  prep.kakao!.login.loginRequired();
  markAccount("응답 시간 초과");
  const report = await collectReport("test", { activeGame: "POE2" }, null, []);
  expect(report).toContain(
    "계정 표시 확인 (3초 전) · +1.3초 시작 페이지에서 로그인 요구",
  );
  expect(report).not.toContain("응답 시간 초과");
  expect(
    await collectReport("test", { serviceChannel: "GGG" }, null, []),
  ).not.toContain("계정 확인");
  expect(vi.getTimerCount()).toBe(0);
});
