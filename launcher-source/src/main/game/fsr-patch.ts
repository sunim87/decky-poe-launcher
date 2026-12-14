import { stat } from "node:fs/promises";
import path from "node:path";
import { LogParser } from "../utils/LogParser";
import { fetchMasterWebRoot } from "../utils/version-sources/masterSocket";
import { isWineEnvironment } from "../utils/wine";
import { logger } from "../utils/logger";

// The client's Web root is the requested version, including on a failed download.
// Only inspect the newest patch session. Never treat "Finished checking files"
// on its own as confirmation that the queued files were written.
export function patchReason(
  log: string,
  remote: string | null,
  coreMtime: number,
) {
  const start = log.lastIndexOf("] Web root: ");
  if (start < 0) return "no-session";
  const session = log.slice(start);
  const local = LogParser.extractVersion(session.split("\n", 1)[0]);
  if (local === "unknown") return "unknown-version";
  if (remote && remote !== "unknown" && local !== remote) return "new-version";
  if (!coreMtime) return "missing-core";
  const ready = session.lastIndexOf("[STARTUP] Device in ");
  const failed = Math.max(
    session.lastIndexOf("Failed writing received data"),
    session.lastIndexOf("Sharing violation"),
  );
  if (failed > ready) return "write-failed";
  if (ready >= 0) return null;
  const checked = session.lastIndexOf("Finished checking files");
  if (checked < 0) return "interrupted-check";
  const queued = session.match(
    /^(\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d)[^\n]*Queue file to download:\s*D3D12[\\/]D3D12Core\.dll/im,
  );
  if (queued) {
    const when = Date.parse(queued[1].replaceAll("/", "-").replace(" ", "T"));
    if (!Number.isFinite(when) || coreMtime <= when) return "pending-core";
  }
  return null;
}

export async function needsPatchIsolation(game: string) {
  if (!isWineEnvironment()) return false;
  const logPath = path.join(game, "logs", "KakaoClient.txt");
  const [remote, core, tail] = await Promise.all([
    fetchMasterWebRoot("POE2", { timeoutMs: 2200 })
      .then((r) => LogParser.extractVersion(r.webRoot))
      .catch(() => null),
    stat(path.join(game, "D3D12", "D3D12Core.dll")).catch(() => null),
    LogParser.readLastPart(logPath, 2 * 1024 * 1024),
  ]);
  const log =
    tail.includes("] Web root: ") || tail.length < 1024 * 1024
      ? tail
      : await LogParser.readLastPart(logPath, 32 * 1024 * 1024);
  const reason = patchReason(log, remote, core?.size ? core.mtimeMs : 0);
  logger.log(
    "[FSR Patch] remote=" +
      (remote ?? "offline") +
      " mode=" +
      (reason ?? "normal"),
  );
  return reason !== null;
}
