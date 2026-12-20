import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";

// launcher.log is shared and append-only. Keep offsets and a small fingerprint,
// never a second copy of the raw log (which may include account information).
type Boundary = { size: number; ino: number; hash: string };
type Mark = Promise<Boundary | undefined>;
export type ScriptLog = { file: string; start: Mark; end?: Mark };

export function storageSuffix(game: string) {
  return game === "POE1" ? ".poe1.storage" : ".poe2.storage";
}

// Include one byte before a bounded window. Drop a partial line that
// may have lost its chat, credential or command prefix at the boundary.
export function completeLogStart(text: string, hasPreviousByte: boolean) {
  return hasPreviousByte ? text.replace(/^[^\n]*(?:\n|$)/, "") : text;
}

async function readBytes(
  handle: fs.FileHandle,
  position: number,
  size: number,
) {
  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, position);
  if (bytesRead !== size) throw new Error("Log changed during read");
  return buffer;
}

async function fingerprint(handle: fs.FileHandle, end: number) {
  const length = Math.min(128, end);
  if (!length) return "";
  const bytes = await readBytes(handle, end - length, length);
  return createHash("sha256").update(bytes).digest("hex");
}

async function boundary(file: string): Mark {
  try {
    const handle = await fs.open(file, "r");
    try {
      const { size, ino } = await handle.stat();
      return { size, ino, hash: await fingerprint(handle, size) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { size: 0, ino: 0, hash: "" };
    return undefined;
  }
}

export function startScriptLog(
  previous: ScriptLog | undefined,
  file: string,
): ScriptLog {
  const start = boundary(file);
  // Also close a failed/short launch for which no stop event arrived.
  if (previous && !previous.end)
    previous.end = previous.file === file ? start : boundary(previous.file);
  return { file, start };
}

export function stopScriptLog(log: ScriptLog) {
  log.end ??= boundary(log.file);
}

export async function readScriptLog(log: ScriptLog | undefined) {
  if (!log) return { label: "선택 게임의 실행 기록 없음", text: "" };
  const unknown = { label: "로그 교체 또는 범위 미확인", text: "" };
  const start = await log.start;
  const end = await log.end;
  if (!start || (log.end && !end)) return unknown;
  try {
    const handle = await fs.open(log.file, "r");
    try {
      const stat = await handle.stat();
      const stop = end?.size ?? stat.size;
      if (stop < start.size || stop > stat.size) return unknown;
      for (const mark of [start, end]) {
        if (
          mark &&
          ((mark.ino && mark.ino !== stat.ino) ||
            mark.hash !== (await fingerprint(handle, mark.size)))
        )
          return unknown;
      }
      const size = stop - start.size;
      const label = end ? "해당 게임 최근 실행" : "이번 실행 이후";
      if (!size) return { label, text: "" };
      const limit = 256 * 1024;
      const prefix = start.size ? 1 : 0;
      const head = await readBytes(
        handle,
        start.size - prefix,
        (size <= limit ? size : limit / 4 - 3) + prefix,
      );
      if (size <= limit) {
        return { label, text: completeLogStart(head.toString("utf8"), !!prefix) };
      }
      // Retain early MAKO initialization as well as failures near shutdown.
      const tail = await readBytes(
        handle,
        stop - (3 * limit) / 4,
        (3 * limit) / 4,
      );
      const first = head.lastIndexOf(10);
      const last = tail.indexOf(10);
      return {
        label,
        text:
          completeLogStart(head.toString("utf8", 0, first + 1), !!prefix) +
          "\n\n\n" +
          (last < 0 ? "" : tail.toString("utf8", last + 1)),
      };
    } finally {
      await handle.close();
    }
  } catch {
    return unknown;
  }
}
