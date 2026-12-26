import type { FileHandle } from "node:fs/promises";

// A short read can still be followed by more data. Never cross the
// requested range, and stop at EOF even if the caller expected more.
export async function readExact(
  handle: FileHandle,
  buffer: Buffer,
  position: number,
  length = buffer.length,
) {
  let used = 0;
  while (used < length) {
    const { bytesRead } = await handle.read(buffer, used, length - used, position + used);
    if (!bytesRead) return false;
    used += bytesRead;
  }
  return true;
}
