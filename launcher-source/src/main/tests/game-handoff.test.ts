// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { beginLauncherHistory, helperExitRecorder, collectReport } from "../game/bug-report";
import { handoff, resumeReports, sleepDirectory } from "../game/game-handoff";
import { beginReportRun, observeClient, recordRun, playingClient, clientSummary, protonLabel, resumeRuns, saveRuns } from "../game/report-session";

it.each(["GE-Proton10-22", "DWProton-11.0-19", "DW-Proton Latest", "proton-cachyos-11.0-20261203-slr", "Proton Experimental"])(
  "reports the Steam selection %s without disclosing directory names", (name) => {
    expect(protonLabel("/home/private/" + name + "/proton", "123 proton-10.0-4b")).toBe(name);
    expect(protonLabel("/home/private/GE-Proton10-22-private/proton", "")).toBe("미확인");
  });

it("only accepts a private session directory under the launcher", () => {
  const env = { POE_LAUNCHER_BASE: "/home/deck/test", POE_SLEEP_DIR: "/home/deck/test/.poe-sleep-a_b01234" };
  expect(sleepDirectory(env)).toBe("Z:\\home\\deck\\test\\.poe-sleep-a_b01234");
  expect(sleepDirectory({ ...env, POE_SLEEP_DIR: "/tmp/.poe-sleep-abcdefgh" })).toBeUndefined();
  for (const unsafe of ["\0", "\n", "\r", "\x1f", ":", "\\"]) {
    const base = "/home/deck/te" + unsafe + "st";
    expect(sleepDirectory({ POE_LAUNCHER_BASE: base, POE_SLEEP_DIR: base + "/.poe-sleep-a_b01234" })).toBeUndefined();
  }
});

it("preserves both reports, not raw logs, and only quits after pinning the live client", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-handoff-"));
  const quit = vi.fn();
  try {
    const game = path.join(dir, "POE2");
    await fs.mkdir(path.join(game, "logs"), { recursive: true });
    for (const id of ["POE1", "POE2"]) {
      const root = path.join(dir, id);
      beginLauncherHistory(id, "Kakao");
      await beginReportRun(root, id, "Kakao");
      recordRun(root, id, "Kakao", { ENABLE_MAKO: "1", SECRET: "never-persist" });
      helperExitRecorder(id)(4);
      observeClient(id, "Kakao", 1234, true);
      if (id === "POE1") observeClient(id, "Kakao", 1234, false);
    }
    const log = path.join(game, "logs", "KakaoClient.txt");
    await fs.writeFile(log, "token=never-persist\n");
    expect(await handoff(dir, 12, () => true, quit)).toBe(false);
    expect(await handoff(dir, 1234, () => false, quit)).toBe(false);
    const task = handoff(dir, 1234, () => true, quit);
    await vi.waitFor(async () => expect(await fs.readFile(path.join(dir, "request"), "utf8")).toBe("1234"));
    expect(quit).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(dir, "reports.json"), "utf8")).not.toContain("never-persist");
    await fs.writeFile(path.join(dir, "ready"), "");
    expect(await task).toBe(true);
    expect(quit).toHaveBeenCalledOnce();
    await fs.appendFile(log, "[INFO Client 123] Closing game gracefully\n");
    beginLauncherHistory("POE2", "Kakao");
    await resumeReports(dir, Date.now() - 4000);
    expect(playingClient()).toBeUndefined();
    expect(clientSummary(path.join(dir, "POE1"), "POE1", "Kakao", "")).toContain("종료 감지");
    const report = await collectReport("test", { activeGame: "POE2" }, game, []);
    expect(report).toContain("정상 종료 절차 확인");
    expect(report).toContain("도우미 종료 코드 4");
    expect(report).toContain("MAKO");
    expect(report).not.toContain("never-persist");
    await expect(fs.stat(path.join(dir, "reports.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
it("keeps Electron alive if the client exits during acknowledgement", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-lost-"));
  try {
    beginLauncherHistory("POE2", "GGG");
    await beginReportRun(dir, "POE2", "GGG");
    observeClient("POE2", "GGG", 42, true);
    const quit = vi.fn();
    const pending = handoff(dir, 42, () => true, quit);
    await vi.waitFor(() => fs.stat(path.join(dir, "request")));
    observeClient("POE2", "GGG", 42, false);
    await fs.writeFile(path.join(dir, "ready"), "");
    expect(await pending).toBe(false);
    expect(quit).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(dir, "reports.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(dir, "request"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(dir, "committed"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("ignores stale acknowledgements and retries in the same session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-retry-"));
  vi.stubEnv("POE_HANDOFF_VERSION", "2");
  try {
    const quit = vi.fn();
    const file = (name: string) => path.join(dir, name);
    let stale = "0".repeat(32);
    for (const pid of [71, 72]) {
      beginLauncherHistory("POE2", "Kakao");
      await beginReportRun(dir, "POE2", "Kakao");
      observeClient("POE2", "Kakao", pid, true);
      let active = true;
      await fs.writeFile(file("ready"), stale);
      const pending = handoff(dir, pid, () => active, quit);
      const request = await vi.waitFor(() => fs.readFile(file("request"), "utf8"));
      const [id, ticket] = request.split(" ");
      expect(id).toBe(String(pid));
      expect(ticket).toMatch(/^[a-f0-9]{32}$/);
      expect(ticket).not.toBe(stale);
      await new Promise(resolve => setTimeout(resolve, 130));
      expect(quit).not.toHaveBeenCalled();
      if (pid === 71) active = false;
      await fs.writeFile(file("ready"), ticket);
      expect(await pending).toBe(active);
      if (!active) expect(await fs.readdir(dir)).not.toContain("request");
      else expect(await fs.readFile(file("committed"), "utf8")).toBe(ticket);
      stale = ticket;
      observeClient("POE2", "Kakao", pid, false);
    }
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("rejects broken history before changing the selected game's run", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-incomplete-"));
  try {
    await beginReportRun(dir, "POE2", "Kakao");
    observeClient("POE2", "Kakao", 2468, true);
    const run = { id: "POE2/Kakao", data: { dir, time: Date.now(), settings: "" }, marks: [], playing: true };
    for (const state of [
      { runs: [run], history: [{ key: run.id, saved: { text: "", priority: [null] } }] },
      { runs: [{ ...run, marks: [["test", { size: -1 }]] }], history: [] },
      { runs: [run, run], history: [] },
      { runs: [{ ...run, data: { ...run.data, time: 1e20 } }], history: [] },
      { runs: [{ ...run, script: "invalid" }], history: [] },
    ]) {
      await fs.writeFile(path.join(dir, "reports.json"), JSON.stringify({ version: 1, ...state }));
      expect(await resumeReports(dir, Date.now())).toBe(false);
      expect(playingClient()).toBe(2468);
    }
  } finally {
    observeClient("POE2", "Kakao", 2468, false);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("does not extend a closed game's unreadable script boundary across another game", async () => {
  vi.stubEnv("POE_LAUNCHER_BASE", "/tmp/test");
  try {
    resumeRuns([{
      id: "POE1/GGG", playing: false, marks: [],
      data: { dir: "C:/POE1", settings: "", time: Date.now() },
      script: { start: { size: 0, ino: 0, hash: "" }, end: undefined },
    }], Date.now());
    const row = (await saveRuns()).find(run => run.id === "POE1/GGG");
    expect(row?.script?.start?.size).toBe(0);
    expect(row?.script?.end).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps Electron alive when a legacy acknowledgement already exists", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-legacy-"));
  vi.stubEnv("POE_HANDOFF_VERSION", undefined);
  try {
    beginLauncherHistory("POE1", "Kakao");
    await beginReportRun(dir, "POE1", "Kakao");
    observeClient("POE1", "Kakao", 88, true);
    await fs.writeFile(path.join(dir, "ready"), "");
    const quit = vi.fn();
    expect(await handoff(dir, 88, () => true, quit)).toBe(false);
    expect(quit).not.toHaveBeenCalled();
    expect(await fs.readdir(dir)).toEqual(["ready"]);
  } finally {
    observeClient("POE1", "Kakao", 88, false);
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
