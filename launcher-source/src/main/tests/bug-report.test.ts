// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";

import {
  contextLog,
  trace,
  summarize,
  cleanDescription,
  deliver,
  collectReport,
  beginLauncherHistory,
  helperExitRecorder,
  ReportPreview,
} from "../game/bug-report";
import { LogParser } from "../utils/LogParser";

const url = "https://decky-poe-reports.example.workers.dev/report";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("only exports known labels", () => {
  expect(summarize("token=secret error 32 /home/private D3D12Core.dll")).toBe(
    "파일 잠금 (32), D3D12Core.dll",
  );
  expect(
    cleanDescription(
      "게임 오류\nhttps://bad.example\nemail@example.org\n--kakao private\nC:\\Users\\name",
    ),
  ).not.toMatch(/private|bad|example|Users/);
});
it("masks pasted starter fragments in the preview and in nearby log context", () => {
  for (const raw of [
    "kakaogamesstarter%3A%2F%2FPOE2%7Clive%7Chidden",
    "daumgamestarter://POE1|live|a.exe|hidden|violet",
    "POE1|live|a.exe|hidden|violet",
    "user_code=hidden",
    "사용자 코드: hidden",
    "인증 정보: hidden",
    'spawnargs: [\n"--kakao",\n"hidden",\n"violet"\n]',
    "--kakao\nhidden\nviolet",
  ]) {
    const description = cleanDescription("카카오 로그인 실패\n" + raw);
    expect(description).toContain("카카오 로그인 실패");
    const context = contextLog(raw + "\n[ERROR] Failed to connect", 600);
    expect(context).toContain("Failed to connect");
    expect(description + context).not.toMatch(
      /hidden|violet|--kakao|starter|spawnargs/,
    );
  }
});
it("never pins raw continuations of a failed starter command as storage evidence", async () => {
  vi.spyOn(LogParser, "readLastPart").mockResolvedValue(
    'spawnargs: [\n"--kakao",\n"bluejay EACCES",\n"violet"\n]\n[ERROR] Failed to connect',
  );
  const report = await collectReport("test", {}, "game", []);
  expect(report).toContain("Failed to connect");
  expect(report).not.toMatch(/bluejay|violet|--kakao|spawnargs|EACCES/);
});
it.each(["POE1", "POE2"])("collects %s locally", async (game) => {
  const read = vi
    .spyOn(LogParser, "readLastPart")
    .mockResolvedValue("Failed writing received data secret");
  const net = vi.fn();
  vi.stubGlobal("fetch", net);
  const report = await collectReport(
    "test",
    { activeGame: game, fsrLiteEnabled: true },
    "game",
    [{ content: "EACCES token", isError: true }],
  );
  expect(report).toContain("Failed writing received data");
  expect(report).not.toMatch(/secret|token/);
  expect(
    read.mock.calls.some(([file]) => file.endsWith("OptiScaler.log")),
  ).toBe(game === "POE2");
  expect(net).not.toHaveBeenCalled();
});
it("does not report the Kakao graphics profile for a GGG launch", async () => {
  const read = vi.spyOn(LogParser, "readLastPart").mockResolvedValue("");
  const report = await collectReport("test", {
    activeGame: "POE2", serviceChannel: "GGG", fsrLiteEnabled: true, frameGenerationMode: "mako",
  }, "game", []);
  expect(report).toContain("카카오 그래픽 설정 미적용");
  expect(report).not.toMatch(/FSR ON|업스케일링 미확인|현재 선택 MAKO/);
  expect(read.mock.calls.some(([file]) => file.endsWith("OptiScaler.log"))).toBe(false);
});
it("does not let a slow preview overwrite another game or revive a closed report", async () => {
  const preview = new ReportPreview();
  let resolve!: (text: string) => void;
  const collect = () => new Promise<string>(done => { resolve = done; });
  const old = preview.prepare(collect);
  expect(preview.matches("old")).toBe(false);
  await preview.prepare(async () => "POE2");
  resolve("POE1");
  await old;
  expect(preview.matches("POE2")).toBe(true);
  expect(preview.matches("POE1")).toBe(false);
  const pending = preview.prepare(collect);
  expect(preview.matches("POE2")).toBe(false);
  preview.clear();
  resolve("late");
  await pending;
  expect(preview.matches("late")).toBe(false);
});
it("does not send when canceled or unconfigured", async () => {
  const net = vi.fn();
  vi.stubGlobal("fetch", net);
  expect(await deliver(url, "test", async () => false)).toBe("취소");
  expect(await deliver("", "test", async () => true)).toBe("미설정");
  expect(net).not.toHaveBeenCalled();
});
it("only confirms receipt on explicit success", async () => {
  const net = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  vi.stubGlobal("fetch", net);
  expect(await deliver(url, "test", async () => true)).toBe("전송 완료");
  expect(net.mock.calls[0][1].body).toBe(JSON.stringify({ report: "test" }));
  expect(await deliver(url, "test", async () => true)).not.toBe("전송 완료");
});
it("retains patch context and stack positions without raw lines", async () => {
  vi.spyOn(LogParser, "readLastPart").mockResolvedValue(
    [
      "2026/12/13 12:00:01 Queue file to download https://private.example/secret/D3D12Core.dll",
      "2026/12/13 12:00:02 Failed writing received data error 32 /home/alice/D3D12Core.dll",
      "2026/12/13 12:00:03 Finished checking files",
      "Authorization: Bearer abc123 error 91",
      "@From alice: error 99",
    ].join("\n"),
  );
  const report = await collectReport("test", {}, "game", [
    {
      timestamp: 1700000000000,
      isError: true,
      content: "TypeError: privateName\n at C:/Users/alice/main.js:123:45",
    },
    ...Array(130).fill({ isError: false, content: "ordinary line" }),
  ]);
  for (const field of [
    "12:00:01",
    "12:00:02",
    "12:00:03",
    "D3D12Core.dll",
    "error 32",
    "TypeError",
    "main.js:123:45",
    "2023-11-15 07:13:20.000",
  ])
    expect(report).toContain(field);
  expect(report).not.toMatch(
    /alice|private|secret|abc123|error 91|error 99|https/i,
  );
});
it("fits the deployed relay even with long logs and Korean text", async () => {
  const log = Array.from(
    { length: 3000 },
    (_, i) => "[CRIT] EACCES error " + i + " D3D12Core.dll",
  ).join("\n");
  vi.spyOn(LogParser, "readLastPart").mockResolvedValue(log);
  const summary = await collectReport(
    "1.4.2-sd.34",
    { activeGame: "POE2", fsrLiteEnabled: true },
    "game",
    [{ isError: true, content: log }],
    "/home/deck",
  );
  expect(summary.length).toBeLessThanOrEqual(4096);
  const report = summary + "\n\n증상\n" + cleanDescription("한".repeat(1500));
  expect(report.length).toBeLessThanOrEqual(5200);
  expect(Buffer.byteLength(JSON.stringify({ report }))).toBeLessThanOrEqual(
    16384,
  );
  expect(report).toContain("error 2999");
});
it("uses the same KST time for a pinned finding and its context after midnight", async () => {
  vi.spyOn(LogParser, "readLastPart").mockResolvedValue(
    "2026-12-14T18:20:21.306Z [ERROR] Patch failed: D3D12Core.dll Access denied",
  );
  const report = await collectReport("test", {}, "game", []);
  expect(report.match(/2026-12-15 03:20:21\.306/g)).toHaveLength(2);
  expect(report).not.toContain("18:20:21.306");
});
it("removes startup noise and groups time-varying repeated events", () => {
  const text = trace(
    [
      "[Main] Renderer is ready to receive fatal errors.",
      "Launcher",
      "MAKO · mako · open",
      "05:39:27.607 Upscaling done: true",
      "05:39:27.629 Upscaling done: true",
      "05:39:27.650 Upscaling done: false",
    ].join("\n"),
    900,
  );
  expect(text).not.toMatch(/치명적|Launcher|MAKO/);
  expect(text).toContain("05:39:27.607 ~ 05:39:27.629 업스케일링 성공 (2회)");
  expect(text).toContain("업스케일링 실패");
  expect(trace("fatal error: error -6", 900)).toContain("치명적 오류");
});
it("keeps the real diagnostic and two adjacent lines on both sides", () => {
  const text = contextLog(
    [
      "Checking files",
      "Starting download",
      "[ERROR] Failed writing received data to disk/application (Failure writing output to destination)",
      "Retrying download",
      "Connection closed",
    ].join("\n"),
    900,
  );
  for (const x of [
    "Checking files",
    "Starting download",
    "Failed writing received data",
    "Failure writing output to destination",
    "Retrying download",
    "Connection closed",
  ])
    expect(text).toContain(x);
});
it("masks private material in errors and surrounding lines", () => {
  const text = contextLog(
    [
      "@From Foo: private message",
      "Connecting to 192.168.1.1:1234 alice@example.com",
      "[CRIT] Access denied C:/Users/Alice/PoE/D3D12Core.dll",
      "Authorization: Bearer abcdef",
      "[ERROR] error -6 /home/bob/secretdata",
      "Chat: user200",
      "[ERROR] failed https://example.org/?id=private",
      "[ERROR] failed 2001:db8::aabb 홍길동 010-2222-3333",
      "cookie=abc",
    ].join("\n"),
    1400,
  );
  expect(text).toContain("Access denied");
  expect(text).toContain("D3D12Core.dll");
  expect(text).toContain("error -6");
  expect(text).not.toMatch(
    /alice|bob|user200|secretdata|Foo|example|abcdef|192|1234|2001|db8|홍길동|2222|cookie/i,
  );
});
it("keeps diagnostic functions, groups preload errors and explains Proton skips", () => {
  const row =
    "ERROR: ld.so: object '/home/Alice/gameoverlayrenderer.so' from LD_PRELOAD cannot be preloaded (wrong ELF class: ELFCLASS32): ignored.";
  const text = contextLog(
    [
      "[ERROR] PowerShell is not available in this Wine/Proton (Steam Deck) environment; the command was skipped.",
      "10:30:01 " + row,
      "10:30:02 " + row,
      "[CRIT Client 123] vkCreateSwapchainKHR failed error -6",
    ].join("\n"),
    900,
  );
  expect(text).toContain("Steam 오버레이 ELF 불일치 · 무시됨 2회");
  expect(text).toContain("vkCreateSwapchainKHR failed error -6");
  expect(text).not.toMatch(/Alice|Client 123|! .*PowerShell/);
  expect(
    contextLog(
      "PowerShell is not available in this Wine/Proton (Steam Deck) environment; the command was skipped.",
      900,
    ),
  ).toContain("명령 생략");
});
it("excludes local and guild chat, usernames and signed URLs", () => {
  const t = contextLog(
    [
      "[INFO Client 34] Alice: hello",
      "[INFO Client 34] <TAG> Bob: hi",
      "[ERROR] vkCreateDevice failed",
      "login Alice",
      "[ERROR] failed https://example.com/file?sig=supersecret",
      "[ERROR] failed user=Alice",
      "[ERROR] failed owner: Bob",
    ].join("\n"),
    900,
  );
  expect(t).toContain("vkCreateDevice failed");
  expect(t).not.toMatch(/Alice|hello|TAG|Bob|example|supersecret/);
});
it.each([
  ["POE2", "Kakao", "KakaoClient.txt"],
  ["POE1", "GGG", "Client.txt"],
] as const)("masks disconnects throughout the %s report and sends only the preview on consent", async (game, channel, log) => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { beginReportRun } = await import("../game/report-session");
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poe-connection-"));
  const net = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", net);
  try {
    await fs.mkdir(path.join(dir, "logs"));
    const file = path.join(dir, "logs", log);
    const row = "2026/12/16 18:20:22 36200000 abcd [INFO Client 991] ";
    await fs.writeFile(file, row + "Abnormal disconnect: Invalid credentials\r\n");
    await beginReportRun(dir, game, channel);
    const reason = "An unexpected disconnection occurred.";
    const detail = row + "Abnormal disconnect: " + reason + " Alice 홍길동 EACCES /home/secret";
    const lines = [
      row.replace("36200000", "36199800") + "Connected to privatezone.login.pathofexile2.com in 17ms.",
      detail,
      row + "Abnormal disconnect: UnknownNickname 장길산 ECONNRESET",
      row + "Failed to load a texture",
      row + "#Player: Abnormal disconnect: Invalid token",
    ];
    await fs.appendFile(file, lines.join("\r\n"));
    expect(contextLog(lines.join("\n"), 900)).not.toMatch(/Alice|홍길동|UnknownNickname|장길산|privatezone|Abnormal/);
    const report = await collectReport("test", { activeGame: game, serviceChannel: channel }, dir,
      [{ isError: true, content: detail }]);
    expect(report).toContain("비정상 접속 해제 2회");
    expect(report).toContain("해제 사유 18:20:22 · " + reason + " […]");
    expect(report).toContain("Failed to load a texture");
    expect(report).not.toMatch(/Invalid|Alice|홍길동|UnknownNickname|장길산|EACCES|ECONNRESET|privatezone|Abnormal|secret|Player/);
    expect(report.length).toBeLessThanOrEqual(4096);
    expect(await deliver(url, report, async () => false)).toBe("취소");
    expect(net).not.toHaveBeenCalled();
    expect(await deliver(url, report, async () => true)).toBe("전송 완료");
    expect(JSON.parse(net.mock.calls[0][1].body)).toEqual({ report });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
it("separates harmless script lines from errors", () => {
  const logs = contextLog(
    [
      "} catch {",
      "Write-Error $_.Exception.Message",
      "exit 1",
      "}",
      "It has either not been recorded, or it failed to be recorded earlier (which is expected if application uses an extension that is not recognized by Fossilize).",
      "ERROR: ld.so: object 'plugin.so' from LD_PRELOAD cannot be preloaded (missing file)",
    ].join("\n"),
    900,
  );
  expect(logs).not.toMatch(/Write-Error|exit 1/);
  expect(logs).toContain("Fossilize 미기록 1회");
  expect(logs).toContain("! ERROR: ld.so");
});
it("isolates launches and only reports the approved settings", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { beginReportRun, recordRun, readSession } =
    await import("../game/report-session");
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poe-report-"));
  try {
    await fs.mkdir(path.join(dir, "logs"));
    const file = path.join(dir, "logs", "KakaoClient.txt");
    await fs.writeFile(file, "[ERROR] old failure\n");
    await beginReportRun(dir, "POE2", "Kakao");
    recordRun(
      dir,
      "POE2",
      "Kakao",
      {
        ENABLE_MAKO: "1",
        WINEDLLOVERRIDES: "dxgi=n,b",
        POE_PROTON_PATH: "/home/Alice/Proton 10.0/proton",
      },
      "multiplier = 2\ntarget_fps = 90\npassword = hidden",
      undefined,
      "normal",
      true,
    );
    await fs.appendFile(file, "[ERROR] current failure\n");
    const result = await collectReport("test", { activeGame: "POE2" }, dir, []);
    expect(result).toContain("current failure");
    expect(result).toContain("MAKO / FSR ON");
    expect(result).toContain("target_fps=90");
    expect(result).toContain("파일 방식 요청 (--no-lmdb)");
    expect(result).not.toMatch(/old failure|Alice|password|hidden/);
    await beginReportRun(dir, "POE2", "Kakao");
    expect((await readSession(file, "POE2", "Kakao")).text).toBe("");
    await fs.writeFile(file, "replacement");
    expect((await readSession(file, "POE2", "Kakao")).label).toContain("로그 교체");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
it("reads host OS instead of the Steam runtime", async () => {
  const { osLabel } = await import("../game/report-session");
  const runtime = 'VERSION_ID="3"\nID=steamrt';
  expect(osLabel("ID=steamos\nVERSION_ID=3.9.8", runtime)).toBe(
    "SteamOS 3.9.8",
  );
  expect(osLabel("", runtime)).toBe("OS 미확인");
  expect(osLabel("", 'ID=bazzite\nVERSION_ID="43"')).toBe("Bazzite 43");
});
it("resolves Proton C and Z mounts without guessing other drives", async () => {
  const { mountedFormat } = await import("../game/report-session");
  const table =
    "1 2 0:1 / / rw - overlay x rw\n2 1 0:2 / /home rw - ext4 x rw\n3 1 0:3 / /home/deck/Game\\040Disk rw - ntfs3 x rw";
  expect(mountedFormat("C:/Games/POE", "/home/deck/compatdata", table)).toBe(
    "ext4",
  );
  expect(mountedFormat("Z:/home/deck/Game Disk/POE", "", table)).toBe("ntfs3");
  expect(mountedFormat("D:/Games/POE", "/home/deck", table)).toBe("미확인");
});
it("converts UTC to KST including date rollover", async () => {
  const { logTimeKst } = await import("../game/report-session");
  expect(logTimeKst("2026-12-13T13:35:14.987Z ok")).toBe(
    "2026-12-13 22:35:14.987 ok",
  );
  expect(logTimeKst("2026-12-13T16:00:00Z ok")).toBe(
    "2026-12-14 01:00:00.000 ok",
  );
});
it("retains only current OptiScaler samples across local midnight", async () => {
  const { optWindow } = await import("../game/report-session");
  const t = new Date(2025, 0, 2, 0, 0, 1).getTime();
  const rows =
    "[23:59:57.0000] stale\n[23:59:59.123456] before\n[00:00:00.9998] after";
  const result = optWindow(rows, t - 2500, t);
  expect(result).not.toContain("stale");
  expect(result).toContain("before");
  expect(result).toContain("after");
  expect(optWindow(rows, t + 1, t)).toBe("");
  expect(optWindow(rows, t - 2500, t + 60000)).toBe("");
});
it("only downgrades latency -6 on confirmed AMD", () => {
  const row =
    "[CRIT Client] NvAPI_D3D_GetLatency((IUnknown*)device, &params) failed error -6";
  expect(contextLog(row, 600, true)).toContain("[호환 경고] AMD");
  for (const text of [
    contextLog(row, 600),
    contextLog(row.replace("-6", "-60"), 600, true),
    contextLog(row.replace("GetLatency", "Other"), 600, true),
  ])
    expect(text).toContain("! [CRIT");
});
it("does not count graphics warnings quoted in chat or connection details", () => {
  const warning = "NvAPI_D3D_GetLatency(device) failed error -6";
  const log = [
    "[INFO Client 92] #Bluejay: " + warning,
    "[INFO Client 92] Abnormal disconnect: " + warning,
    "[CRIT Client 92] " + warning,
  ].join("\n");
  const report = contextLog(log, 600, true);
  expect(report).toContain("GetLatency error -6 1회");
  expect(report).not.toContain("로그 없음");
});
it("preserves both ends of long errors and separates SleepStatus only for AMD -6", () => {
  const line =
    "[CRIT Client] generic.cpp:1284 NvAPI_D3D_GetSleepStatus(" +
    "device, ".repeat(70) +
    ") failed error -6";
  const detail = contextLog(line, 700, false);
  expect(detail).toContain("generic.cpp:1284");
  expect(detail).toContain("…");
  expect(detail).toContain("failed error -6");
  expect(contextLog(line, 700, true)).toContain(
    "[호환 경고] AMD · NvAPI_D3D_GetSleepStatus",
  );
  expect(contextLog(line.replace("-6", "-8"), 700, true)).toContain(
    "failed error -8",
  );
});
it("times client lifecycle, tolerates PID handover and avoids guessing exit intent", async () => {
  const { beginReportRun, observeClient, clientSummary } =
    await import("../game/report-session");
  const dir = "test-run-local";
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  beginLauncherHistory("POE2", "Kakao");
  await beginReportRun(dir, "POE2", "Kakao");
  helperExitRecorder("POE2")(4);
  const summary = (msg = "") => clientSummary(dir, "POE2", "Kakao", msg);
  expect(summary()).toContain("감지 기록 없음");
  clock.mockReturnValue(15000);
  observeClient("POE2", "Kakao", 1, true);
  observeClient("POE2", "Kakao", 2, true);
  observeClient("POE2", "Kakao", 1, false);
  expect(summary()).toContain("게임 실행 중");
  clock.mockReturnValue(65000);
  observeClient("POE2", "Kakao", 2, false);
  expect(summary()).toContain("종료 확인 중");
  clock.mockReturnValue(70000);
  expect(summary()).toContain("5.0초 · 감지 유지 50.0초");
  const graceful =
    "2026/12/13 22:44:58 10694443 a1e5a9bf [INFO Client 1556] Closing game gracefully";
  expect(summary(graceful)).toContain("정상 종료 절차 확인");
  expect(summary(graceful)).not.toContain("사용자 종료");
  expect(summary(graceful + "\nEXCEPTION_ACCESS_VIOLATION")).toContain(
    "종료 단서 혼재",
  );
  expect(
    summary("[INFO Client 1556] Player: Closing game gracefully"),
  ).toContain("종료 원인 미확인");
  expect(summary("code=4 exited")).toContain("종료 원인 미확인");
  expect(summary("exit requested by user")).toContain("사용자 종료 요청");
  expect(summary("EXCEPTION_ACCESS_VIOLATION")).toContain("충돌 의심");
  expect(summary("@From Test: fatal exception")).toContain("종료 원인 미확인");
  expect(summary("[INFO Client 1556] Bluejay: fatal exception")).toContain("종료 원인 미확인");
  expect(summary("[INFO Client 1556] <team> Bluejay: exit requested by user")).toContain("종료 원인 미확인");
  expect(summary("[INFO Client 1556] Abnormal disconnect: 0xc0000005")).toContain("종료 원인 미확인");
  const report = await collectReport("test", { activeGame: "POE2" }, dir, [
    {
      content:
        "[KakaoDirectLaunch] Game process exited (code=4, signal=null) after 0.3s",
      isError: false,
    },
  ]);
  expect(report).toContain("도우미 종료 코드 4");
  expect(report).not.toContain("code=4");
});

it("groups only correlated AMD Streamline sleep warnings", () => {
  const head =
    "2026/12/13 22:44:06 10641969 cb0f9bdb [CRIT Client 1556] [STREAMLINE] [22-44-06][streamline][error][tid:1560]";
  const first =
    head +
    "generic.cpp:1275[setSleepMode] NvAPI_D3D_SetSleepMode(device, &params) failed error -6";
  const second =
    head +
    "reflexEntry.cpp:504[slSetData] ctx.compute->setSleepMode(ctx.constants) failed 1 (Error)";
  const pair = first + "\n\n" + second;
  const grouped = contextLog(pair, 900, true);
  expect(grouped).toContain("Streamline 후속 경고 1회");
  expect(grouped).not.toContain("! 오류 후보");
  for (const text of [
    second,
    pair.replace("tid:1560", "tid:123"),
    pair.replace("-6", "-8"),
    pair.replace("22:44:06", "22:44:05"),
  ]) {
    expect(contextLog(text, 900, true)).toContain("failed 1 (Error)");
  }
  expect(contextLog(pair, 900, false)).toContain("failed 1 (Error)");
});
it("pins both LMDB errors and patch permissions before noisy recent warnings", async () => {
  const log = [
    ...["Pipelines", "Shaders"].map(
      (n) =>
        "2026/12/14 07:23:40 123 abc [CRIT Client 1664] Failed to open LMDB environment at C:\\users\\Alice\\AppData\\Local\\Path of Exile 2\\" +
        n +
        ". Error: Access denied.",
    ),
    "2026/12/14 07:23:41 [ERROR] Patch failed: D3D12Core.dll Access denied",
    ...Array.from(
      { length: 150 },
      (_, i) => "[WARN Client 123] Failed to load: " + i,
    ),
  ].join("\n");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { beginReportRun } = await import("../game/report-session");
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poe-lmdb-"));
  let r: string;
  try {
    await fs.mkdir(path.join(dir, "logs"));
    beginLauncherHistory("POE2", "Kakao");
    await beginReportRun(dir, "POE2", "Kakao");
    await fs.writeFile(path.join(dir, "logs", "KakaoClient.txt"), log);
    r = await collectReport(
      "test",
      { activeGame: "POE2", fsrLiteEnabled: true },
      dir,
      [],
      "/home/deck",
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  for (const n of ["Pipelines", "Shaders"]) {
    expect(r).toContain("그래픽 캐시 접근 거부 (" + n + " · LMDB)");
    expect(r).toContain(
      "Failed to open LMDB environment at […]/" + n + ". Error: Access denied",
    );
  }
  expect(r).toContain("패치 권한 · D3D12Core.dll · 접근 거부");
  expect(r).toContain("Patch failed: D3D12Core.dll Access denied");
  expect(r).not.toContain("Alice");
  expect(r.length).toBeLessThanOrEqual(4096);
});
