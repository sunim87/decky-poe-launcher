import { stat } from "node:fs/promises";
import path from "node:path";

import { GAME_SERVICE_PROFILES } from "../config/GameServiceProfiles";
import { logger } from "../utils/logger";
import { LogParser } from "../utils/LogParser";
import { fetchMasterWebRoot } from "../utils/version-sources/masterSocket";
import { isWineEnvironment } from "../utils/wine";

const profile = GAME_SERVICE_PROFILES["Kakao Games"];
const WEB_ROOT = "] Web root: ";

// Check only the lines with a relevant marker. A long session can have a
// 32 MiB log tail, so avoid splitting or copying all of it to remove chat.
function inChat(log: string, index: number) {
  const prefix = log.slice(Math.max(0, index - 8192), index);
  const start = prefix.lastIndexOf("\n") + 1;
  // A clipped prefix cannot establish whether this was player chat.
  return (!start && index > prefix.length) || LogParser.isClientChat(prefix.slice(start));
}

function lastMarker(log: string, marker: string) {
  let index = log.lastIndexOf(marker);
  while (index > 0 && inChat(log, index))
    index = log.lastIndexOf(marker, index - 1);
  return index;
}

// The client's Web root is the requested version, including on a failed download.
// Only inspect the newest patch session. Never treat "Finished checking files"
// on its own as confirmation that the queued files were written.
export function patchReason(
  log: string,
  remote: string | null,
  coreMtime: number,
) {
  const start = lastMarker(log, WEB_ROOT);
  if (start < 0 || lastMarker(log, profile.logStartMarker) > start)
    return "no-session";
  const session = log.slice(start);
  const local = LogParser.extractVersion(session.split("\n", 1)[0]);
  if (local === "unknown") return "unknown-version";
  if (remote && remote !== "unknown" && local !== remote) return "new-version";
  if (!coreMtime) return "missing-core";
  const ready = lastMarker(session, "[STARTUP] Device in ");
  const failures = /Failed writing received data|Failure writing output to destination|Sharing violation/gi;
  failures.lastIndex = ready + 1;
  for (const match of session.matchAll(failures))
    if (!inChat(session, match.index)) return "write-failed";
  // A retry can enqueue the same DLL twice. A timestamp from the first
  // attempt cannot prove the later write finished.
  let queued = -1;
  const requests = /Queue file to download:[ \t]*D3D12[\\/]D3D12Core\.dll(?![\w.-])/gi;
  for (const match of session.matchAll(requests))
    if (!inChat(session, match.index)) queued = match.index;
  if (ready >= 0 && ready > queued) return null;
  const checked = lastMarker(session, "Finished checking files");
  if (checked < 0 || checked < queued) return "interrupted-check";
  if (queued >= 0) {
    const line = session.lastIndexOf("\n", queued) + 1;
    const date = session.slice(line, line + 19);
    if (!/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d$/.test(date)) return "pending-core";
    const when = Date.parse(date.replaceAll("/", "-").replace(" ", "T"));
    if (!Number.isFinite(when) || coreMtime <= when) return "pending-core";
  }
  return null;
}

export async function needsPatchIsolation(game: string) {
  if (!isWineEnvironment()) return false;
  const logPath = path.join(game, "logs", profile.logFileName);
  const [remote, core, tail] = await Promise.all([
    fetchMasterWebRoot("POE2", { timeoutMs: 2200 })
      .then((r) => LogParser.extractVersion(r.webRoot))
      .catch(() => null),
    stat(path.join(game, "D3D12", "D3D12Core.dll")).catch(() => null),
    LogParser.readLastPart(logPath, 2 * 1024 * 1024),
  ]);
  const log =
    lastMarker(tail, WEB_ROOT) >= 0 ||
    lastMarker(tail, profile.logStartMarker) >= 0 ||
    tail.length < 1024 * 1024
      ? tail
      : await LogParser.readLastPart(logPath, 32 * 1024 * 1024);
  const reason = patchReason(
    log,
    remote,
    core?.isFile() && core.size ? core.mtimeMs : 0,
  );
  logger.log(
    "[FSR Patch] remote=" +
      (remote ?? "offline") +
      " mode=" +
      (reason ?? "normal"),
  );
  return reason !== null;
}
