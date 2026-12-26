import * as fs from "node:fs/promises";
import path from "node:path";

import { LogParser } from "../utils/LogParser";
import { readExact } from "../utils/read-exact";
import { isWineEnvironment } from "../utils/wine";

// ValveSoftware/wine#339: NtMapViewOfSection may reject LMDB's reserved
// view when it is larger than the file. Never resize or rewrite a game DB.
const page = 4096;
type CacheState = "affected" | "reserved" | "missing" | "unavailable" | "other";
async function cacheState(dir: string): Promise<CacheState> {
  if (!(await fs.lstat(dir)).isDirectory()) return "other";
  const file = path.join(dir, "data.mdb");
  const info = await fs.lstat(file);
  if (!info.isFile()) return "other";
  if (info.size === 0) return "unavailable";
  if (info.size !== 2 * page) return "other";
  const handle = await fs.open(file, "r");
  try {
    const data = Buffer.alloc(2 * page);
    if (!(await readExact(handle, data, 0))) return "other";
    const size = data.readBigUInt64LE(40);
    const valid = [0, page].every(offset =>
      data.readUInt32LE(offset + 24) === 0xbeefc0de &&
      data.readUInt32LE(offset + 28) === 3 &&
      data.readBigUInt64LE(offset + 40) === size &&
      data.readUInt32LE(offset + 48) === page
    );
    if (!valid || size <= BigInt(data.length)) return "other";
    return size === 100n * 1024n ** 3n ? "affected" : "reserved";
  } finally {
    await handle.close();
  }
}

function cacheError(error: NodeJS.ErrnoException): CacheState {
  if (error.code === "ENOENT") return "missing";
  if (["EACCES", "EPERM", "EBUSY"].includes(error.code ?? "")) return "unavailable";
  return "other";
}

type Channel = "Kakao" | "GGG";
async function priorCacheEvidence(installPath: string, channel: Channel, dir: string) {
  const logs = path.join(installPath, "logs");
  const file = path.join(logs, channel === "GGG" ? "Client.txt" : "KakaoClient.txt");
  if (!path.isAbsolute(installPath) || !(await fs.lstat(installPath)).isDirectory() ||
      !(await fs.lstat(logs)).isDirectory() ||
      !(await fs.lstat(file)).isFile()) return false;

  // Only the most recent client session counts. Don't match quoted chat text.
  const tail = await LogParser.readLastPart(file, 256 * 1024);
  const expected = dir.replaceAll("/", "\\").toLowerCase();
  const denied = new Set<string>();
  const modes = new Map<string, string>();
  let pid: string | undefined;
  for (const line of tail.split(/\r?\n/).reverse()) {
    const client = line.match(/^[\d :./a-f-]*\[(?:CRIT|ERROR|WARN|INFO|DEBUG) Client (\d+)\]\s+(.+)$/i);
    if (line.includes("LOG FILE OPENING") && (!client || client[2].startsWith("*****"))) break;
    if (!client) continue;
    pid ??= client[1];
    if (client[1] !== pid || client[2].startsWith("Web root:")) break;
    // A successful workaround removes the denial lines on the next run.
    // Keep file mode only when both caches confirm it on this same client.
    const mode = client[2].match(/^\[(ENTITY2|SHADER)\]\s+LMDB Cache\s*:?\s*(ON|OFF)\b/i);
    if (mode) {
      const component = mode[1].toUpperCase();
      if (!modes.has(component)) modes.set(component, mode[2].toUpperCase());
      if (modes.get("ENTITY2") === "OFF" && modes.get("SHADER") === "OFF") return true;
      continue;
    }
    const match = client[2].match(/^Failed to open LMDB environment at (.+)[\\/](Shaders|Pipelines)\. Error: Access (?:is )?denied\.?\s*$/i);
    if (!match || match[1].replaceAll("/", "\\").toLowerCase() !== expected) continue;
    denied.add(match[2].toLowerCase());
    if (denied.size === 2) return true;
  }
  return false;
}

export async function graphicsCacheArgs(
  game: string, env: NodeJS.ProcessEnv, installPath?: string, channel?: Channel,
): Promise<string[]> {
  const root = env.LOCALAPPDATA;
  const proton = env.POE_PROTON_PATH;
  if ((game !== "POE1" && game !== "POE2") || env.POE_LMDB_MODE === "native" ||
      !root || !path.isAbsolute(root) || !proton?.startsWith("/") ||
      !proton.endsWith("/proton") || !isWineEnvironment()) return [];
  try {
    const versionFile = path.win32.join("Z:" + path.posix.dirname(proton), "version");
    const version = await fs.readFile(versionFile, "utf8");
    if (!/^(?:\d+\s+)?proton-10\.0-4b$/.test(version.trim())) return [];
    const dir = path.join(root, game === "POE1" ? "Path of Exile" : "Path of Exile 2");
    if (!(await fs.lstat(dir)).isDirectory()) return [];
    const states: CacheState[] = [];
    for (const name of ["Shaders", "Pipelines"]) {
      const state = await cacheState(path.join(dir, name)).catch(cacheError);
      if (state === "other") return [];
      states.push(state);
    }
    // One exact match is enough if the other cache hasn't been created or opened yet.
    if (states.includes("affected") && !states.includes("reserved")) return ["--no-lmdb"];
    if (installPath && channel && !states.every(state => state === "missing") &&
        await priorCacheEvidence(installPath, channel, dir)) return ["--no-lmdb"];
    return [];
  } catch {
    // Unverified installs and unavailable logs keep the game's defaults.
    return [];
  }
}
