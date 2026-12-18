// @vitest-environment node
import { expect, it } from "vitest";

import { cleanDescription } from "../../shared/report-description";

function masked(raw: string) {
  const value = cleanDescription(raw);
  expect(cleanDescription(value)).toBe(value);
  expect(value.length).toBeLessThanOrEqual(1000);
  return value;
}

it.each([
  "Cedar+dev@example.org",
  "https://login.invalid/auth?token=Cedar&user=Mint",
  "https://login.invalid/O'Cedar?code=Mint",
  "192.0.2.17:21276",
  "[2001:db8::abcd%eth0]:21276",
  "010-3210-5678",
  "+82 (10) 3210 5678",
  "00:11:22:33:44:55",
  "76561198000000000",
  "계정: Cedar",
  "계정은 Cedar",
  "아이디는: Mint123",
  "카카오 계정은: 민트",
  "카카오 ID는：Cedar",
  "이름: 민트",
  "인증번호 123456",
  "인증 코드가 123456",
  "OTP=123456",
  "MOTP: 123456",
  "[OTP] 123456",
  "[MOTP] 코드: 123456",
  "인증번호를 123456으로 입력",
  "인증 코드는 [123456]",
  "OTP 123 456",
  "인증번호 입력: 123456",
  "OTP 번호는: 123456",
  "PIN 3388",
  "verification code is 123456",
  "2FA code: 123456",
  "닉네임 민트",
  "실명: 민트",
  "성명 민트",
  "캐릭터명은 민트",
  "카카오 ID Mint",
  "user ID Cedar",
  "ID=Mint",
  "Cedar.a123456789abcdefa123456789abcdef.Mint",
  "사용자 코드=Mint",
  'user_id="Cedar Mint"',
  "닉네임: 민트",
  'access_token="Cedar+Mint"',
  "apiKey=Mint",
  "session_id=Mint",
  "토큰: Cedar",
  "/home/Cedar/Path of Exile/KakaoClient.txt",
  String.raw`C:\Users\Cedar Mint\Games\PathOfExile_KG.exe`,
  String.raw`C:\Users\O'Cedar Mint\Games\Client.txt`,
])("keeps diagnostics around a sensitive span (%s)", (value) => {
  const output = masked("23:23:07 로그인 실패 " + value + " 오류 10054");
  expect(output).toContain("23:23:07 로그인 실패");
  expect(output).toContain("오류 10054");
  expect(output).toContain("[…]");
  expect(output).not.toMatch(
    /Cedar|Mint|민트|example|eth0|21276|abcd|192\.0|5678|123|456|3388/i,
  );
  expect(output).not.toContain(value);
});

it("recognises safe session diagnostics without mistaking them for credentials", () => {
  const line =
    "2026-12-17 23:23:07 로그인 토큰 만료 · Login session has timed out. Invalid token.";
  expect(masked(line)).toBe(line);
});

it("keeps failed verification context and distinguishes a grouped code from a socket error", () => {
  expect(masked("OTP 인증 코드가 123456으로 옴")).toBe("OTP […]으로 옴");
  expect(masked("인증번호가 123456으로 옵니다. 로그인 실패")).toBe(
    "[…]으로 옵니다. 로그인 실패",
  );
  const line = "인증번호 입력 후 로그인 실패. OTP 오류 10054 HTTP 401";
  expect(masked(line)).toBe(line);
});

it("keeps the HTTP status after a URL even if the query has private fields", () => {
  const line = "로그인 실패 https://example.org/?token=Mint&code=Cedar 401";
  expect(masked(line)).toBe("로그인 실패 […] 401");
});

it("excludes ambiguous credential blocks and wrapped arguments", () => {
  for (const data of [
    "Authorization: Bearer Cedar\n Mint",
    "Set-Cookie: key=Cedar; id=Mint",
    "token=\nCedar\nMint",
    'user_code: "Cedar\nMint"',
    "password=cedar mint",
    "비번: Cedar\n Mint",
    "패스워드=Cedar",
    "OTP:\nCedar",
    "token Cedar Mint",
    "session: { user: Cedar, account: Mint }",
    "--kakao\nCedar\nMint",
    'spawnargs: [\n"Cedar", "Mint"\n]',
    "kakaogamesstarter%3a%2f%2fpoe2%7Clive%7Ca.exe%7CCedar%7CMint",
  ]) {
    const output = masked("접속 해제\n" + data);
    expect(output).toContain("접속 해제");
    expect(output).not.toMatch(/Cedar|Mint|kakao|starter|spawnargs/i);
  }
});

it("removes multiple fields and control characters before masking", () => {
  const output = masked(
    "게임 종료 계정: Cedar, to\u200bken=Mint; HTTP 401\n이메일 Cedar@example.org 접속 실패",
  );
  expect(output).toContain("게임 종료");
  expect(output).toContain("HTTP 401");
  expect(output).toContain("접속 실패");
  expect(output).not.toMatch(/Cedar|Mint|example|\u200b/);
});

it("keeps the deployed size limit and the same preview when truncated", () => {
  masked("가".repeat(995) + " 인증번호 입력 중");
  expect(masked("한".repeat(1200))).toHaveLength(1000);
  expect(masked("가".repeat(988) + " 로그인 Cedar@example.org")).not.toContain(
    "Cedar",
  );
  expect(
    masked("https://example.org/".padEnd(1994, "a") + " Cedar"),
  ).not.toContain("Cedar");
});
