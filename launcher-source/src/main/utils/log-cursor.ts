import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";

import { readExact } from "./read-exact";

import type { FileHandle } from "node:fs/promises";

export interface LogCursor {
  size: number;
  ino: number;
  mtime: number;
  digest?: string;
  cutLine?: boolean;
}

// Client logs may be truncated and rewritten in place between two reads.
// Keep only the digest of the last 128 bytes, never the player's text.
export function logDigest(bytes: Buffer) {
  return createHash("sha256").update(bytes.subarray(-128)).digest("hex");
}

export async function readLogBytes(fd: FileHandle, start: number, end: number) {
  const bytes = Buffer.alloc(end - start);
  if (!(await readExact(fd, bytes, start)))
    throw Object.assign(new Error("Log changed during read"), { code: "EAGAIN" });
  return bytes;
}

export async function digestAt(fd: FileHandle, end: number) {
  if (!end) return undefined;
  return logDigest(await readLogBytes(fd, Math.max(0, end - 128), end));
}

// Unchanged files cost a single stat during patching. Read the cursor and
// the next bounded slice from one handle so rotation cannot mix two files.
export async function readLogUpdate(file: string, previous: LogCursor) {
  const info = await stat(file);
  if (!info.isFile()) throw new Error("Expected a log file");
  if (info.size === previous.size && info.ino === previous.ino &&
      info.mtimeMs === previous.mtime) return;
  const fd = await open(file, "r");
  try {
    const { size, ino, mtimeMs } = await fd.stat();
    const replaced = size < previous.size || previous.ino !== ino ||
      (!!previous.digest && (await digestAt(fd, previous.size)) !== previous.digest);
    const start = Math.max(replaced ? 0 : previous.size, size - 2 * 1024 * 1024);
    const clipped = start > (replaced ? 0 : previous.size);
    const block = await readLogBytes(fd, clipped ? start - 1 : start, size);
    const bytes = clipped ? block.subarray(1) : block;
    const digest = bytes.length >= Math.min(128, size) && size > 0
      ? logDigest(bytes) : await digestAt(fd, size);
    return {
      cursor: { size, ino, mtime: mtimeMs, digest },
      interrupted: replaced || start > previous.size,
      cutLine: clipped && block[0] !== 10,
      data: bytes.toString("utf8"),
    };
  } finally {
    await fd.close();
  }
}
