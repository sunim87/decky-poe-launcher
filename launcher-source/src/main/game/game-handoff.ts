import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { validateLauncherSummaries, resumeLauncherSummaries, saveLauncherSummaries } from "./bug-report";
import { playingClient, resumeRuns, saveRuns } from "./report-session";

const limit = 128 * 1024;

export function sleepDirectory(env = process.env) {
  const dir = env.POE_SLEEP_DIR;
  // NUL and line breaks are refused on purpose.
  // eslint-disable-next-line no-control-regex
  if (!dir?.startsWith("/") || /[\\:\x00-\x1f]/.test(dir) || path.posix.normalize(dir) !== dir ||
      path.posix.dirname(dir) !== env.POE_LAUNCHER_BASE ||
      !/^\.poe-sleep-[a-z0-9_]{8}$/.test(path.posix.basename(dir))) return;
  return path.win32.normalize("Z:" + dir);
}

export async function resumeReports(dir: string, ended: number) {
  const file = path.join(dir, "reports.json");
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > limit) return false;
    const state = JSON.parse(await fs.readFile(file, "utf8"));
    if (state.version !== 1 || !Array.isArray(state.runs) || state.runs.length > 4 ||
        !Array.isArray(state.history) || state.history.length > 4) return false;
    validateLauncherSummaries(state.history);
    resumeRuns(state.runs, ended);
    resumeLauncherSummaries(state.history);
    return true;
  } catch {
    return false;
  } finally {
    await fs.unlink(file).catch(() => {});
  }
}

// The helper acknowledges only after obtaining a pidfd. On timeout leave the
// pre-existing renderer-free Electron path intact. No timer survives handoff.
export async function handoff(dir: string, pid: number, allowed: () => boolean,
                              quit: () => void) {
  const current = () => allowed() && playingClient() === pid;
  if (!current()) return false;
  const state = JSON.stringify({
    version: 1, runs: await saveRuns(), history: saveLauncherSummaries(),
  });
  if (Buffer.byteLength(state) > limit || !current()) return false;
  const file = (name: string) => path.join(dir, name);
  // An abort just before acknowledgement must not poison the next launch.
  // A legacy helper understands only a bare PID and an empty ready marker.
  const ticket = process.env.POE_HANDOFF_VERSION === "2"
    ? randomUUID().replaceAll("-", "") : "";
  const owned: string[] = [];
  let committed = false;
  try {
    // Legacy helpers cannot distinguish retries. A marker that predates
    // this request must never be taken as confirmation for the next PID.
    if (!ticket && await fs.lstat(file("ready")).catch(() => null)) return false;
    for (const [name, data] of [
      ["reports.json", state],
      ["pid.tmp", ticket ? pid + " " + ticket : String(pid)],
    ]) {
      const handle = await fs.open(file(name), "wx", 0o600);
      owned.push(name);
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
    }
    if (!current()) return false;
    await fs.rename(file("pid.tmp"), file("request"));
    owned.push("request");
    for (let attempt = 0; attempt < 20 && current(); attempt++) {
      await delay(100);
      const marker = await fs.lstat(file("ready")).catch(() => null);
      if (!marker?.isFile() || marker.size !== ticket.length) continue;
      const ack = await fs.readFile(file("ready"), "utf8").catch(() => null);
      if (ack !== ticket) continue;
      if (!current()) return false;
      // Commit and quit in the same turn to exclude stop/tray events.
      writeFileSync(file("committed"), ticket, { flag: "wx" });
      owned.push("committed");
      quit();
      committed = true;
      return true;
    }
    return false;
  } finally {
    if (!committed) {
      await Promise.all(owned.map(name => fs.unlink(file(name)).catch(() => {})));
    }
  }
}
