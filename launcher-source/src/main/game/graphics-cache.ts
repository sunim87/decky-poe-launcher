import * as fs from "node:fs/promises";
import path from "node:path";
import { isWineEnvironment } from "../utils/wine";

// ValveSoftware/wine#339: NtMapViewOfSection may reject LMDB's reserved
// view when it is larger than the file. Never resize or rewrite a game DB.
const page = 4096;
async function emptyReservedMap(dir: string): Promise<boolean> {
  if (!(await fs.lstat(dir)).isDirectory()) return false;
  const file = path.join(dir, "data.mdb");
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size !== 2 * page) return false;
  const handle = await fs.open(file, "r");
  try {
    const data = Buffer.alloc(2 * page);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    return bytesRead === data.length && [0, page].every(offset =>
      data.readUInt32LE(offset + 24) === 0xbeefc0de &&
      data.readUInt32LE(offset + 28) === 3 &&
      data.readBigUInt64LE(offset + 40) === 100n * 1024n ** 3n &&
      data.readUInt32LE(offset + 48) === page
    );
  } finally {
    await handle.close();
  }
}

export async function graphicsCacheArgs(game: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const root = env.LOCALAPPDATA;
  const proton = env.POE_PROTON_PATH;
  if ((game !== "POE1" && game !== "POE2") || env.POE_LMDB_MODE === "native" ||
      !root || !path.isAbsolute(root) || !proton?.startsWith("/") ||
      !proton.endsWith("/proton") || !isWineEnvironment()) return [];
  try {
    const versionFile = path.win32.join("Z:" + path.posix.dirname(proton), "version");
    const version = await fs.readFile(versionFile, "utf8");
    if (!/^\d+\s+proton-10\.0-4b$/.test(version.trim())) return [];
    const dir = path.join(root, game === "POE1" ? "Path of Exile" : "Path of Exile 2");
    if (!(await fs.lstat(dir)).isDirectory()) return [];
    for (const name of ["Shaders", "Pipelines"]) {
      if (!(await emptyReservedMap(path.join(dir, name)))) return [];
    }
    return ["--no-lmdb"];
  } catch {
    // New installs, custom paths and unreadable files keep the game's defaults.
    return [];
  }
}
