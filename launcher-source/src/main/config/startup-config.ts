import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_CONFIG } from "../../shared/config";
import { ACTIVE_GAMES, SERVICE_CHANNELS } from "../../shared/types";

const options: Record<string, readonly string[]> = {
  activeGame: ACTIVE_GAMES,
  serviceChannel: SERVICE_CHANNELS,
  frameGenerationMode: ["", "off", "lsfg", "mako"],
  lsfgMultiplier: ["2", "3", "4"],
  resolutionMode: ["1440x960", "1080x720", "fullscreen"],
  processWatchMode: ["resource-saving", "always-on"],
  closeAction: ["minimize", "close"],
  newsOpenMode: ["inline", "modal"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Date.parse alone also accepts strings such as "0" as overdue dates.
export function isReservationTime(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function validReservation(value: unknown): value is Record<string, unknown> & { id: string } {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    !!value.id.trim() &&
    isReservationTime(value.targetTime) &&
    ACTIVE_GAMES.some((game) => value.gameId === game) &&
    SERVICE_CHANNELS.some((service) => value.serviceId === service)
  );
}

// electron-store parses config.json during module initialization, before the
// normal error UI exists. Only inspect the file once, never on store.get().
export function repairStartupConfig(file: string) {
  let original: Buffer;
  try {
    original = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const raw = original.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const config = isRecord(parsed) ? parsed : {};
  let changed = config !== parsed || raw.startsWith("\uFEFF");
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG)) {
    if (!Object.hasOwn(config, key)) continue; // Store fills missing defaults.
    const value = config[key];
    // ProcessWatcher reads these entries directly when identifying a client.
    // Repair only broken slots here, outside the recurring process checks.
    if (key === "gameInstallPaths" && isRecord(value)) {
      for (const service of SERVICE_CHANNELS) {
        if (!Object.hasOwn(value, service)) continue;
        const paths = value[service];
        if (!isRecord(paths)) {
          value[service] = { ...DEFAULT_CONFIG.gameInstallPaths[service] };
          changed = true;
          continue;
        }
        for (const game of ACTIVE_GAMES) {
          if (Object.hasOwn(paths, game) && typeof paths[game] !== "string") {
            paths[game] = "";
            changed = true;
          }
        }
      }
      continue;
    }
    // Both the launch button and the repair dialog compare cached versions
    // before the game has produced fresh logs. Ignore only broken entries.
    if (key === "knownGameVersions" && isRecord(value)) {
      for (const game of ACTIVE_GAMES) {
        for (const service of SERVICE_CHANNELS) {
          const id = game + "_" + service;
          if (!Object.hasOwn(value, id)) continue;
          const entry = value[id];
          if (
            !isRecord(entry) ||
            typeof entry.version !== "string" ||
            !entry.version.trim() ||
            (entry.webRoot !== undefined && typeof entry.webRoot !== "string")
          ) {
            delete value[id];
            changed = true;
          }
        }
      }
      continue;
    }
    if (key === "patchReservations" && Array.isArray(value)) {
      const ids = new Set<string>();
      const seen = new Set<string>();
      const valid = [];
      for (const item of value) {
        if (!validReservation(item)) continue;
        const signature = JSON.stringify([item.id, item.gameId, item.serviceId, item.targetTime]);
        if (seen.has(signature)) continue;
        seen.add(signature);
        // ID collisions used to silently remove both games on the first run.
        if (ids.has(item.id)) {
          item.id = randomUUID();
          changed = true;
        }
        ids.add(item.id);
        // Only an in-memory patcher retry can run without a saved reservation.
        if (Object.hasOwn(item, "retryCount")) {
          delete item.retryCount;
          changed = true;
        }
        valid.push(item);
      }
      if (valid.length !== value.length) changed = true;
      config[key] = valid;
      continue;
    }
    if (
      typeof value !== typeof fallback ||
      (isRecord(fallback) && !isRecord(value)) ||
      (Array.isArray(fallback) && !Array.isArray(value)) ||
      (options[key] && !options[key].includes(value as string))
    ) {
      config[key] = fallback;
      changed = true;
    }
  }
  if (!changed) return;

  // Preserve the exact bytes locally before replacing a damaged file. Any
  // failure before the final rename leaves the user's original in place.
  const backup = path.join(
    path.dirname(file),
    "config-recovery-" + randomUUID() + ".bak",
  );
  const temp = backup + ".tmp";
  writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* Keep original error. */
    }
    throw error;
  }
  return path.basename(backup);
}
