// @vitest-environment node
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { beginLauncherHistory, collectReport } from "../game/bug-report";
import { watchKakao } from "../game/poe1-navigation";
import { beginReportRun, kst, observeClient } from "../game/report-session";

vi.mock("../utils/logger", () => ({ getLogHistory: () => [] }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));

it("separates launcher and server causes using only masked POE2 report text", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poe2-only-"));
  const file = path.join(dir, "logs", "KakaoClient.txt");
  try {
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "");
    vi.useFakeTimers({ toFake: ["performance", "Date"] });
    vi.setSystemTime(new Date("2026-12-17T14:20:58.220Z"));
    const login = "Connected to seo.login.pathofexile2.com in 6ms.";
    const drop =
      "Abnormal disconnect: 서버 접속이 예기치 못하게 해제되었습니다.";
    const entered = [
      "Got Instance Details from login server",
      "Connect time to instance server was 154ms",
    ];
    const cases = [
      {
        rows: [login, drop, login, ...entered],
        must: ["재접속 확인", "인스턴스 연결 154ms"],
        omit: ["다시 시작해 주세요"],
      },
      {
        web: true,
        rows: [],
        must: ["카카오 로그인 HTTP 403", "실행 요청 없음"],
        omit: ["인스턴스 연결"],
      },
      {
        rows: Array.from({ length: 9 }, () => [login, drop]).flat(),
        must: ["인스턴스 정보 수신 전 해제 9회", "147ms", "필수 항목 확인 1회"],
        omit: ["로그인 성공", "만료", "재접속 확인"],
      },
      {
        rows: [login, "[Auth] Session expired. account=HiddenValue", drop],
        must: ["접속 단서", "Session expired."],
        omit: ["재접속 확인", "HTTP 403"],
      },
      {
        absent: true,
        rows: [],
        must: ["사용자 코드 누락", "실행 요청 없음"],
        omit: ["Session expired", "HTTP 403", "비정상 접속 해제"],
      },
      {
        rows: [
          "Async connecting to seo.login.pathofexile2.com:21276",
          "Failed to connect to login server at 192.0.2.5:21276 (socket error 10054)",
        ],
        must: ["연결 완료 미확인", "socket error 10054"],
        omit: ["해제 9회"],
      },
      {
        rows: [login, ...entered],
        must: ["인스턴스 연결 154ms"],
        omit: ["해제 사유", "재접속 확인", "연결 완료 미확인"],
      },
    ];
    for (const [index, c] of cases.entries()) {
      const attempt = watchKakao("POE2");
      const prep = attempt.preparation;
      beginLauncherHistory("POE2", "Kakao", prep);
      prep.pageHandled("Poe2MainHandler");
      vi.advanceTimersByTime(1400);
      if (c.web) {
        prep.pageHandled("KakaoLoginHandler");
        prep.kakao!.login.issue(
          "http",
          "https://accounts.kakao.com/login?token=HiddenValue",
          403,
        );
        prep.problem("로그인에 실패했습니다. 계정: HiddenValue HTTP 403");
      } else {
        prep.pageHandled("LauncherCheckHandler");
        prep.kakao!.receive(true, !c.absent);
        if (c.absent) prep.problem("카카오 실행 인증 정보 누락");
        else {
          await beginReportRun(dir, "POE2", "Kakao");
          vi.advanceTimersByTime(1000);
          prep.kakao!.request(true);
          prep.kakao!.spawnConfirmed("HiddenValue" + index);
          vi.advanceTimersByTime(2100);
          attempt.confirm();
          observeClient("POE2", "Kakao", 123, true);
          const clock = (tick: number) =>
            kst(Date.now() + tick)
              .slice(0, 19)
              .replaceAll("-", "/");
          const rows = c.rows.map((text, i) => {
            const tick = 1000 * Math.floor(i / 2) + 1000 + (i % 2) * 147;
            return (
              clock(tick) +
              " " +
              tick +
              " abcd [INFO Client 123] " +
              text +
              "\n"
            );
          });
          await fs.appendFile(
            file,
            rows.join("") +
              clock(56000) +
              " 56000 aaaa [INFO Client 123] Closing game gracefully\n",
          );
          vi.advanceTimersByTime(62000);
          observeClient("POE2", "Kakao", 123, false);
          vi.advanceTimersByTime(4000);
        }
      }
      const report = await collectReport(
        "test",
        { activeGame: "POE2" },
        dir,
        [],
      );
      for (const t of c.must) expect(report).toContain(t);
      for (const t of c.omit) expect(report).not.toContain(t);
      if (c.rows.length) expect(report).toContain("정상 종료 절차 확인");
      expect(report).not.toMatch(
        /HiddenValue|192\.0\.2|accounts\.kakao|seo\.login|21276/,
      );
      expect(report.length).toBeLessThanOrEqual(4096);
      attempt.cancel();
    }
  } finally {
    vi.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
