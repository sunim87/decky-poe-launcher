// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

import {
  beginLauncherHistory,
  collectReport,
  contextLog,
} from "../game/bug-report";
import { LaunchPreparation, safeLaunchError } from "../game/launch-preparation";

const entries = vi.hoisted(
  () => [] as { content: string; isError: boolean; timestamp?: number }[],
);
vi.mock("../utils/logger", () => ({ getLogHistory: () => [...entries] }));

beforeEach(() => {
  entries.length = 0;
});
function report(game = "POE2", channel = "Kakao") {
  return collectReport(
    "test",
    { activeGame: game, serviceChannel: channel },
    null,
    entries,
  );
}
function start(game = "POE2", channel = "Kakao") {
  const prep = new LaunchPreparation("카카오 실행 창 생성");
  beginLauncherHistory(game, channel, prep);
  return prep;
}

it("shows the install conflict without exposing the chosen directory", () => {
  const detail = "POE1에 등록된 폴더입니다. POE1과 POE2의 설치 폴더를 따로 지정해 주세요";
  expect(safeLaunchError("D:\\Users\\Player\\Game " + detail + ".")).toBe(detail);
});

it("keeps the preparation error ahead of unrelated version warnings", async () => {
  const prep = start();
  prep.enter("카카오 시작 페이지");
  prep.problem(
    new Error(
      "net::ERR_NAME_NOT_RESOLVED (-105) loading https://private.example/start?key=leak",
    ),
    "URL_LOAD_FAILED",
  );
  entries.push({
    timestamp: 1700000000000,
    isError: true,
    content:
      "[KakaoStartFailure] 오류 코드: KAKAO_START_BUTTON_TIMEOUT\n덤프 위치 /home/홍길동/dump\n" +
      JSON.stringify(
        {
          name: "Error",
          message:
            "Poe2MainHandler timed out while waiting for the Kakao game start button.",
          stack: "at privateName",
          config: { user: "PrivateNickname" },
        },
        null,
        2,
      ),
  });
  for (let i = 0; i < 60; i++) {
    entries.push(
      {
        isError: false,
        content:
          "[POE2] master socket failed (dns): getaddrinfo ENOTFOUND patch.pathofexile2.com",
      },
      {
        isError: false,
        content:
          "[POE1] gh-pages fallback failed (network): ECONNRESET private.example",
      },
      {
        isError: false,
        content:
          "[POE2] gh-pages fallback failed (network): gh-pages fetch failed: getaddrinfo ENOTFOUND nerdhead-lab.github.io",
      },
    );
  }
  const result = await report();
  expect(result).toContain("런처 오류 1건");
  expect(result).toContain("카카오 실행 창 생성 → 카카오 시작 페이지");
  expect(result).toContain(
    "URL_LOAD_FAILED · net::ERR_NAME_NOT_RESOLVED (-105)",
  );
  expect(result).toContain(
    "2023-11-15 07:13:20.000 KST · KAKAO_START_BUTTON_TIMEOUT",
  );
  expect(result).toContain(
    "timed out while waiting for the Kakao game start button",
  );
  expect(result).toContain(
    "[백그라운드 버전 조회 경고] 패치 서버 getaddrinfo ENOTFOUND / 보조 서버 getaddrinfo ENOTFOUND",
  );
  expect(result.indexOf("KAKAO_START_BUTTON_TIMEOUT")).toBeLessThan(
    result.indexOf("ENOTFOUND"),
  );
  expect(result).not.toMatch(
    /POE1|ECONNRESET|private|홍길동|leak|github\.io|pathofexile2\.com/i,
  );
  expect(result.length).toBeLessThanOrEqual(4096);
});

it("does not infer launch failure from DNS warnings alone", async () => {
  const prep = start();
  prep.enter("사용자 입력 대기");
  entries.push({
    isError: false,
    content:
      "[POE2] master socket failed (dns): getaddrinfo ENOTFOUND example.org",
  });
  const pending = await report();
  expect(pending).toContain("런처 오류 0건");
  expect(pending).toContain("사용자 입력 대기");
  expect(pending).not.toMatch(/실행 준비 중 또는|실패|example\.org/);
  prep.done();
  expect(await report()).not.toContain("사용자 입력 대기");
});

it("keeps an isolated masked reason even after the logger rolls over, then clears on retry", async () => {
  const prep = start();
  prep.enter("OptiScaler·FSR 설정");
  prep.problem(
    new Error(
      "EACCES: permission denied, open 'C:/Users/Alice/OptiScaler.ini'",
    ),
  );
  entries.push(...Array(200).fill({ isError: false, content: "noise" }));
  start("POE1");
  start("POE2", "GGG");
  expect(await report("POE2", "GGG")).not.toContain("EACCES");
  expect(await report("POE1")).not.toContain("EACCES");
  const result = await report();
  expect(result).toContain("OptiScaler·FSR 설정");
  expect(result).toContain("EACCES · permission denied · OptiScaler.ini");
  expect(result).not.toMatch(/Alice|Users|C:\//);
  start();
  expect(await report()).not.toContain("EACCES");
});

it("does not forward Error JSON, credentials or raw protocol arguments as context", async () => {
  start();
  const raw = "kakaogamesstarter://POE2|live|FakeName|aBcDe|zzXX";
  entries.push(
    { isError: false, content: "[Main] Window Open Request: " + raw },
    {
      isError: false,
      content:
        '[Main] Popup/Window closing: "이태희님 환영합니다" (https://x.test)',
    },
    {
      isError: true,
      content:
        "[FrameGeneration] Game launch preparation failed: " +
        JSON.stringify(
          {
            name: "Error",
            message: "mako-render의 version = 2 설정이 필요합니다. 임의이름",
            stack: "C:/Users/Alice/data",
            spawnargs: ["--kakao", "aBcDe", "zzXX", "error 345"],
            env: { key: "PrivateNickname" },
            headers: { cookie: "value" },
          },
          null,
          2,
        ),
    },
    { isError: false, content: "Failed to load " + encodeURIComponent(raw) },
    {
      isError: false,
      content: '[Launcher] Request warning: {\n"data": "Customer27"\n}',
    },
    {
      isError: true,
      content:
        "[KakaoDirectLaunch] Missing token/userCode in starter payload; cannot launch directly.",
    },
  );
  const result = await report();
  expect(result).toContain("mako-render의 version = 2 설정이 필요합니다");
  expect(result).toContain("카카오 실행 인증 정보 누락");
  expect(result).not.toMatch(
    /FakeName|aBcDe|zzXX|Alice|token|userCode|cookie|이태희|Customer27|임의이름|error 345|PrivateNickname|kakaogamesstarter/i,
  );
  expect(contextLog("ERROR daumgamestarter%3A%2F%2FaBcDe", 500)).not.toContain(
    "aBcDe",
  );
});

it("only accepts recognised fragments from error objects and messages", () => {
  expect(
    safeLaunchError({
      code: "ERR_PRIVATE_NAME",
      message: "임의이름 me@host.me 10.0.0.1",
    }),
  ).toBe("");
  expect(
    safeLaunchError({
      get message() {
        throw Error("private");
      },
    }),
  ).toBe("");
  expect(
    safeLaunchError({ code: "ENOSPC", message: "/home/이름/Content.ggpk" }),
  ).toBe("ENOSPC · Content.ggpk");
  expect(safeLaunchError("Abnormal disconnect: EACCES Alice")).toBe("");
  expect(safeLaunchError("Failed to connect https://a.b?error=1234")).toBe(
    "Failed to connect",
  );
});

it("keeps a validation error separate from the launch attempt even with identifying URLs", async () => {
  const prep = start();
  prep.enter("카카오 실행 자동화");
  entries.push({
    isError: true,
    content:
      "[Account] Validation timed out at: https://example.net/u/Alice?key=abc",
  });
  const result = await report();
  expect(result).toContain("[런처 오류] [Account] Validation timed out");
  expect(result).toContain("마지막 단계");
  expect(result).not.toMatch(/Alice|example\.net|key=abc|실패 · 카카오/);
});

it("preserves a specific automation failure if the general watchdog fires at the same time", async () => {
  const prep = start();
  prep.enter("카카오 실행 자동화");
  prep.automationFailure(
    "Poe2MainHandler",
    "KAKAO_START_BUTTON_TIMEOUT",
    new Error(
      "Poe2MainHandler timed out while waiting for the Kakao game start button.",
    ),
  );
  prep.problem("Process timed out", undefined, true);
  prep.enter("서비스 점검 확인");
  prep.enter("카카오 실행 자동화");
  const result = await report();
  expect(result).toContain("카카오 게임 시작 버튼 대기");
  expect(result).toContain("KAKAO_START_BUTTON_TIMEOUT");
  expect(result).not.toMatch(/Process timed out|지연·중단 가능/);
});

it("keeps a page identified before navigation finishes and forgets it on direct launch", () => {
  const prep = start();
  prep.enter("카카오 시작 페이지");
  prep.pageHandled("KakaoQRLoginHandler");
  prep.enter("서비스 점검 확인");
  prep.enter("카카오 실행 자동화");
  expect(prep.summary()).toContain("카카오 로그인");
  prep.pageHandled("UnknownNickname");
  expect(prep.summary()).not.toContain("UnknownNickname");
  prep.pageHandled("LauncherCheckHandler");
  expect(prep.summary()).toContain("카카오 실행 요청 확인");
  prep.enter("카카오 실행 정보 확인");
  prep.enter("설치 경로 조회");
  expect(prep.summary()).not.toContain("카카오 로그인");
  prep.done();
  prep.pageHandled("PoeMainHandler");
  expect(prep.summary()).toBe("");
});

it.each([
  ["KakaoQRLoginHandler", "카카오 로그인"],
  ["KakaoAuthHandler", "카카오 동의 확인"],
  ["SecurityCenterHandler", "카카오 본인 인증"],
  ["PrivateNickname", "카카오 실행 자동화"],
])("maps %s to a known step without including page data", (handler, label) => {
  const prep = start();
  prep.enter("카카오 실행 자동화");
  prep.automationFailure(
    handler,
    "KAKAO_AUTOMATION_HANDLER_FAILURE",
    new TypeError(
      "Cannot read properties of undefined (reading 'PrivateNickname')",
    ),
  );
  expect(prep.summary()).toContain(label);
  expect(prep.summary()).toContain("KAKAO_AUTOMATION_HANDLER_FAILURE");
  expect(prep.summary()).toContain("Cannot read properties of undefined");
  expect(prep.summary()).not.toMatch(/PrivateNickname|Handler/);
});

it.each([
  "FSR 원본 복원 실패",
  "FSR 폴더를 확인해 주세요",
  "잘못된 FSR 파일 이름",
  "설치 파일 다운로드가 완료되지 않았습니다",
])("keeps %s and discards identifying data", (message) => {
  expect(safeLaunchError(new Error(message + ".\n/home/SomeName/backup"))).toBe(
    message,
  );
});
