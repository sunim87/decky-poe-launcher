import * as fs from "node:fs/promises";

import { wineProcess } from "./game-process-context";

// /proc reports a zero file size. readFile would allocate an unknown-size
// buffer per PID and decode the entire command line, including login options.
// Share only within one serial scan. Overlapping scans own separate storage.
export function createWineProcessReader() {
  const scratch = Buffer.alloc(1024);
  return async (pid: string) => {
    const file = await fs.open("Z:\\proc\\" + pid + "\\cmdline", "r");
    let buffer = scratch;
    let used = 0;
    let first = -1;
    try {
      for (;;) {
        if (used === buffer.length) {
          // At most two Linux arguments (32 × 4 KiB per argument on x86).
          if (used >= 256 * 1024) throw new Error("Process path too long");
          const larger = Buffer.alloc(used * 2);
          buffer.copy(larger);
          buffer.fill(0);
          buffer = larger;
        }
        const start = used;
        const { bytesRead } = await file.read(buffer, used, buffer.length - used, null);
        used += bytesRead;
        const bytes = buffer.subarray(0, used);
        if (!bytesRead) return wineProcess(bytes);
        // Short reads can split a UTF-8 code point or a Wine loader prefix.
        // Only decode complete arguments, or the final bytes at EOF.
        if (first < 0) first = bytes.indexOf(0, start);
        if (first < 0) continue;
        if (bytes.indexOf(0, Math.max(first + 1, start)) >= 0)
          return wineProcess(bytes);
        if (first >= start) {
          const exe = wineProcess(bytes.subarray(0, first));
          if (!exe.isWineLoader) return exe;
        }
      }
    } finally {
      buffer.fill(0, 0, used);
      await file.close();
    }
  };
}
