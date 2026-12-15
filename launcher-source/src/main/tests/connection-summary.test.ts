// @vitest-environment node
import { it, expect } from "vitest";
import { connectionSummary } from "../game/connection-summary";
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
it("distinguishes a login connection from instance entry", () => {
  expect(parse(login)).toContain("인스턴스 연결 미확인");
  expect(parse(login + details)).toContain("정보 수신");
  expect(parse(login + details)).not.toContain("재접속 확인");
});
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

it("reports context creation separately from delivered frames", async () => {
  const { makoEvidence, optiEvidence } =
    await import("../game/opti-diagnostics");
  expect(makoEvidence("MAKO Renderer: enabled")).toEqual([]);
  expect(makoEvidence("swapchain_image_count_compatibility = true")).toEqual([]);
  expect(makoEvidence(
    "MAKO Renderer: Game Swapchain Images compatibility active: policy=application-minimum; lifetime=process; generated-headroom=disabled",
  )).toEqual(["MAKO 스왑체인 호환 모드 활성화 기록 확인"]);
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
