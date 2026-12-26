// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import {
  beginLauncherHistory,
  collectReport,
  contextLog,
  helperExitRecorder,
  ReportPreview,
} from "../game/bug-report";
import { optiEvidence } from "../game/opti-diagnostics";
import {
  beginReportRun,
  observeClient,
  readSession,
  recordRun,
} from "../game/report-session";

const entries = vi.hoisted(() => [] as { content: string; isError: boolean }[]);
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof fs>(),
}));
vi.mock("../utils/logger", () => ({ getLogHistory: () => [...entries] }));

it("invalidates consent for an old preview after another launch has begun", async () => {
  const preview = new ReportPreview();
  beginLauncherHistory("POE1", "Kakao");
  const text = await preview.prepare(async () => "old preview");
  expect(preview.matches(text)).toBe(true);
  beginLauncherHistory("POE1", "Kakao");
  expect(preview.matches(text)).toBe(false);
  const next = await preview.prepare(async () => "fresh preview");
  expect(preview.matches(next)).toBe(true);
});

it.each(["POE1", "POE2"])("keeps %s log read failures when the shared fallback is empty", async game => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-read-"));
  const file = path.join(dir, "logs", "KakaoClient.txt");
  try {
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(path.join(dir, "logs", "Client.txt"), "");
    beginLauncherHistory(game, "Kakao");
    await beginReportRun(dir, game, "Kakao");
    recordRun(dir, game, "Kakao", {});
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
      if (name === file) throw Object.assign(Error("private-location"), { code: "EACCES" });
      return open(name, flags, mode);
    });
    try {
      const report = await collectReport("test", { activeGame: game }, dir, []);
      expect(report).toContain("게임 (KST) · 로그 읽기 실패 · 접근 거부");
      expect(report).not.toContain("private-location");
    } finally {
      spy.mockRestore();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.each(["Kakao Games/POE1", "GGG/POE2"])("rejects a preview after switching to %s during consent", async next => {
  let selection = "Kakao Games/POE2";
  const preview = new ReportPreview(() => selection);
  const text = await preview.prepare(async () => "preview");
  expect(preview.matches(text)).toBe(true);
  selection = next;
  expect(preview.matches(text)).toBe(false);
  selection = "Kakao Games/POE2";
  expect(preview.matches(text)).toBe(false);
  expect(preview.matches(await preview.prepare(async () => "fresh"))).toBe(true);
});

it("reports the most recent OptiScaler initialization settings", () => {
  const result = optiEvidence(
    [
      "FSR.Fsr4ForceEnableInt8: 3",
      "FFX upscaler [0]: 4.1.1",
      "FSR.Fsr4ForceEnableInt8: 0",
      "FFX upscaler [0]: 4.1.2",
    ].join("\n"),
  );
  expect(result).toContain("FFX[0] 4.1.2");
  expect(result).not.toMatch(/설정값 3 확인|4\.1\.1/);
});

it.each([true, false])(
  "keeps FSR evidence scoped to the launch even if the user toggled FSR after playing (launch=%s)",
  async (enabled) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-toggle-"));
    try {
      beginLauncherHistory("POE2", "Kakao");
      await beginReportRun(dir, "POE2", "Kakao");
      recordRun(dir, "POE2", "Kakao", {
        WINEDLLOVERRIDES: enabled ? "dxgi=n,b" : "",
      });
      const log = path.join(dir, "OptiScaler.log");
      const time = new Date();
      const local = new Date(time.getTime() - time.getTimezoneOffset() * 60000);
      await fs.writeFile(
        log,
        "[" + local.toISOString().slice(11, 23) + "] Upscaling done: true\n",
      );
      await fs.utimes(log, time, new Date(time.getTime() + 100));
      const report = await collectReport(
        "test",
        { activeGame: "POE2", fsrLiteEnabled: !enabled },
        dir,
        [],
      );
      expect(report).toContain(
        "현재 선택 OFF / FSR " + (enabled ? "OFF" : "ON"),
      );
      expect(report.includes("최근 업스케일링 성공")).toBe(enabled);
      expect(report.includes("OptiScaler · 이번 실행")).toBe(enabled);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

it("does not read unrelated logs after changing the install directory", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-moved-"));
  try {
    await beginReportRun(path.join(dir, "first"), "POE1", "Kakao");
    const file = path.join(dir, "second", "logs", "KakaoClient.txt");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "[ERROR] unrelated location\n");
    expect((await readSession(file, "POE1", "Kakao")).text).toBe("");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.each([
  '{"name":"Bluejay","uid":"violet"}',
  "accountName=Bluejay",
  "OTP: 456321",
  "OTP:\n  456321",
  "OTP 456321",
  "보안 코드 456321",
  "pwd=violet",
  "userCode:\n  Bluejay",
  "토큰:\n  violet",
  '"accessToken":\n  "violet"',
  "apiSecret:\n  violet",
  '"account":\n  "Bluejay"',
  "이메일:\n  Bluejay",
  "O\u200bTP:\n  456321",
  "OTP\n  456321",
  "세션 ID:\n  violet",
  "apiSecret=violet",
  "steamID64=Bluejay",
  "user_name=Bluejay",
  "auth_code: 456321",
  "전화번호: 010.1234.5678",
  "Authorization: Bearer\n  Bluejay",
  "https%3A%2F%2Fprivate.example%2FBluejay",
])("does not expose sensitive adjacent fields %s", (fragment) => {
  const text = contextLog(
    fragment + "\n[ERROR] Failed to load D3D12Core.dll",
    900,
  );
  expect(text).toContain("D3D12Core.dll");
  expect(text).not.toMatch(
    /Bluejay|violet|456321|010[.]1234|private[.]example/,
  );
});

it("omits the partial first chat line of an untracked or rewritten log from the preview", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-tail-"));
  try {
    const file = path.join(dir, "logs", "Client.txt");
    await fs.mkdir(path.dirname(file));
    const chat = "[INFO Client 23] #Bluejay: quoted ";
    const evidence = "Violet ENOSPC\n[ERROR] real failure EACCES\n";
    const log = chat + evidence.padEnd(256 * 1024, ".");
    const preview = () =>
      collectReport("test", { activeGame: "POE1", serviceChannel: "GGG" }, dir, []);
    await fs.writeFile(file, log);
    const untracked = await preview();
    await fs.writeFile(file, "previous launch\n");
    await beginReportRun(dir, "POE1", "GGG");
    await fs.writeFile(file, log);
    const replaced = await preview();
    for (const report of [untracked, replaced]) {
      expect(report).toContain("real failure");
      expect(report).not.toMatch(/Violet|ENOSPC|저장 공간/);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("retains early login evidence from a long Kakao session after GGG has appended to the same log", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-shared-login-"));
  try {
    const file = path.join(dir, "logs", "Client.txt");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "[INFO Client 22] #Bluejay: ");
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.appendFile(file,
      "Violet ENOSPC\n" +
      "2026/12/14 18:22:11 40 1a [INFO Client 22] Abnormal disconnect: Login failed\n" +
      "ordinary line\n".repeat(21000));
    await beginReportRun(dir, "POE2", "GGG");
    await fs.appendFile(file,
      "2026/12/14 19:22:11 100 ab [INFO Client 66] Abnormal disconnect: Invalid credentials\n");
    const log = await readSession(file, "POE2", "Kakao");
    expect(await log.loginStart?.()).toContain("Login failed");
    expect(await log.loginStart?.()).not.toContain("Violet");
    const report = await collectReport("test", { activeGame: "POE2" }, dir, []);
    expect(report).toContain("첫 64KiB");
    expect(report).toContain("Login failed");
    expect(report).not.toMatch(/Invalid credentials|ENOSPC/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("does not let a later GGG run enter the Kakao fallback log in a shared directory", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-fallback-"));
  try {
    await fs.mkdir(path.join(dir, "logs"));
    const file = path.join(dir, "logs", "Client.txt");
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.appendFile(file, "[ERROR] failed Kakao client 321\n");
    await beginReportRun(dir, "POE2", "GGG");
    await fs.appendFile(file, "[ERROR] failed GGG client 654\n");
    const kakao = await readSession(file, "POE2", "Kakao");
    expect(kakao.text).not.toContain("654");
    expect(kakao.text).toContain("321");
    const ggg = await readSession(file, "POE2", "GGG");
    expect(ggg.text).toContain("654");
    expect(ggg.text).not.toContain("321");
    await fs.writeFile(
      file,
      "[ERROR] replacement 888 from the current GGG session\n",
    );
    expect((await readSession(file, "POE2", "Kakao")).text).not.toContain(
      "888",
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("does not attribute the tail of a rewritten longer log to the selected launch", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-rewritten-"));
  try {
    const file = path.join(dir, "logs", "KakaoClient.txt");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "old log\n".repeat(30));
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.writeFile(file, "replacement header\n" + ".".repeat(500) + "\n[INFO Client] Closing game gracefully\n");
    const result = await readSession(file, "POE2", "Kakao");
    expect(result.label).toContain("로그 교체");
    expect(result.text).toContain("replacement header");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("never borrows another launch's login when the delayed summary is read", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-head-"));
  try {
    const file = path.join(dir, "logs", "KakaoClient.txt");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "prior\n");
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.appendFile(file, "first login\n" + "x".repeat(300000));
    const result = await readSession(file, "POE2", "Kakao");
    expect(await result.loginStart?.()).toContain("first login");
    await fs.writeFile(file, "other session login\n" + "y".repeat(300000));
    expect(await result.loginStart?.()).toBe("");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("does not diagnose a crash or MAKO startup from hidden command arguments", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-hidden-args-"));
  const clock = vi.spyOn(Date, "now");
  try {
    const script = path.join(dir, "launcher.log");
    const game = path.join(dir, "logs", "KakaoClient.txt");
    await fs.mkdir(path.dirname(game));
    await beginReportRun(dir, "POE1", "Kakao", script);
    observeClient("POE1", "Kakao", 23, true);
    await fs.writeFile(game, 'spawnargs: [\n"--kakao",\n"Violet 0xc0000005"\n]\n');
    await fs.writeFile(
      script,
      "--kakao\nMAKO Renderer: mako-fg operation=context-open width=1240 height=720 outputs=2\n",
    );
    observeClient("POE1", "Kakao", 23, false);
    clock.mockReturnValue(Date.now() + 6000);
    const report = await collectReport("test", { activeGame: "POE1" }, dir, [], "/base");
    expect(report).toContain("종료 원인 미확인");
    expect(report).not.toMatch(/Violet|충돌 의심|1240×720|0xc0000005/);
  } finally {
    clock.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("rejects a report that overlapped a new launcher request", async () => {
  beginLauncherHistory("POE2", "Kakao");
  const collecting = collectReport("test", { activeGame: "POE2" }, null, []);
  beginLauncherHistory("POE2", "Kakao");
  await expect(collecting).rejects.toThrow("다시");
});

it("discards a preview if a launch started while resolving the game path", async () => {
  const { ReportPreview } = await import("../game/bug-report");
  const preview = new ReportPreview();
  const pending = preview.prepare(async () => {
    await Promise.resolve();
    return "outdated";
  });
  beginLauncherHistory("POE1", "Kakao");
  await expect(pending).rejects.toThrow("다시");
  expect(preview.matches("outdated")).toBe(false);
});

it("keeps reports isolated across POE2 → POE1 → POE2 and channel changes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "poe-switch-"));
  try {
    const file = path.join(tmp, "launcher.log");
    const dir = (game: string) => path.join(tmp, game);
    const report = (game: string, channel = "Kakao") =>
      collectReport(
        "test",
        { activeGame: game, serviceChannel: channel },
        dir(game),
        [...entries],
        "/base",
      );
    const init = async (game: string, width: number, channel = "Kakao") => {
      beginLauncherHistory(game, channel);
      await fs.mkdir(path.join(dir(game), "logs"), { recursive: true });
      await beginReportRun(dir(game), game, channel, file);
      recordRun(dir(game), game, channel, { ENABLE_MAKO: "1" });
      const record = helperExitRecorder(game);
      observeClient(game, channel, 1, true);
      await fs.appendFile(
        file,
        "MAKO Renderer: mako-fg operation=context-open width=" +
          width +
          " height=800 outputs=2\n",
      );
      await fs.appendFile(
        path.join(
          dir(game),
          "logs",
          channel === "GGG" ? "Client.txt" : "KakaoClient.txt",
        ),
        "[WARN Client 123] Failed to load D3D12Core.dll error " + width + "\n",
      );
      entries.push({
        content: "[ERROR] Failed to load dxgi.dll error " + (width + 1),
        isError: true,
      });
      observeClient(game, channel, 1, false);
      return record;
    };
    await fs.writeFile(file, "old error 999\n");
    const previous = await init("POE2", 1280);
    const next = await init("POE1", 1920);
    next(6);
    previous(4);
    entries.push({ content: "password=secret", isError: true });
    const second = await report("POE2");
    expect(second).toContain("1280×800");
    expect(second).toContain("런처 오류 1건");
    expect(second).toContain("도우미 종료 코드 4");
    expect(second).toContain("error 1281");
    expect(second).not.toMatch(/1920|1921|종료 코드 6|secret|error 999/);
    const first = await report("POE1");
    expect(first).toContain("1920×800");
    expect(first).toContain("런처 오류 2건");
    expect(first).toContain("도우미 종료 코드 6");
    expect(first).toContain("error 1921");
    expect(first).not.toMatch(/1280|1281|secret|종료 코드 4/);
    await init("POE2", 1440);
    previous(9);
    entries.splice(0, entries.length);
    const retry = await report("POE2");
    expect(retry).toContain("1440×800");
    expect(retry).not.toMatch(/1280|1920|도우미 종료 코드/);
    expect(await report("POE1")).toContain("error 1921");
    expect(await report("POE1", "GGG")).not.toMatch(/1920|1921|1440|종료 코드/);
    await init("POE2", 1360, "GGG");
    expect(await report("POE2", "GGG")).toContain("1360×800");
    expect(await report("POE2")).toContain("1440×800");
    expect(await report("POE2")).not.toContain("1360×800");
    beginLauncherHistory("POE2", "Kakao");
    entries.push({ content: "Failed to connect error 404", isError: true });
    const failed = await report("POE2");
    expect(failed).toContain("게임 시작 전 중단");
    expect(failed).toContain("error 404");
    expect(failed).not.toMatch(/1280|1440|1920|1360|종료 코드/);
    expect(await report("POE2", "GGG")).toContain("1360×800");
    expect(await report("POE1")).toContain("1920×800");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
