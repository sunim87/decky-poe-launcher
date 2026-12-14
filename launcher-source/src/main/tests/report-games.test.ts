// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  beginLauncherHistory,
  collectReport,
  helperExitRecorder,
} from "../game/bug-report";
import {
  beginReportRun,
  observeClient,
  recordRun,
} from "../game/report-session";

const entries = vi.hoisted(() => [] as { content: string; isError: boolean }[]);
vi.mock("../utils/logger", () => ({ getLogHistory: () => [...entries] }));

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
