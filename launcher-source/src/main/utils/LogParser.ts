import fs from "node:fs/promises";

import { digestAt, readLogBytes, type LogCursor } from "./log-cursor";
import { compareVersions, isPatchRevision } from "../../shared/version";
import { GameServiceProfile } from "../config/GameServiceProfiles";

const patchSegment = /\/patch\/([^/?#\s]+)(?=[/?#\s]|$)/;

export class LogParser {
  // Client logs include player messages. A quoted patch line is not a
  // session boundary, a download instruction or a startup notification.
  public static isClientChat(line: string) {
    return /\[INFO Client(?: \d+)?\][ \t]*(?:[#$%&!@]|\[Chat\]|(?:<[^>\r\n]*>[ \t]*)?[\p{L}\p{N}_-]+:\s)/iu.test(
      line,
    );
  }

  /**
   * Reads up to N bytes, skipping a first line that lost its prefix.
   */
  public static async readLastPart(
    logPath: string,
    readSize: number = 2 * 1024 * 1024,
    requireReadable = false,
  ): Promise<string> {
    try {
      const fd = await fs.open(logPath, "r");
      try {
        const { size } = await fd.stat();
        const start = Math.max(0, size - readSize);
        if (start >= size) return "";
        const block = await readLogBytes(fd, Math.max(0, start - 1), size);
        if (!start) return block.toString("utf8");
        const end = block.indexOf(10);
        return end < 0 ? "" : block.toString("utf8", end + 1);
      } finally {
        await fd.close();
      }
    } catch (_e) {
      if (requireReadable && (_e as NodeJS.ErrnoException).code !== "ENOENT")
        throw _e;
      return "";
    }
  }

  /** Capture the cursor and its file identity from the same open log. */
  public static async findLastMarkerPosition(
    logPath: string,
    marker: string,
    readSize: number = 2 * 1024 * 1024,
    boundary?: LogCursor,
  ): Promise<LogCursor> {
    try {
      const fd = await fs.open(logPath, "r");
      try {
        const { size, ino, mtimeMs } = await fd.stat();
        const floor =
          boundary &&
          boundary.ino === ino &&
          boundary.size <= size &&
          (boundary.digest
            ? boundary.digest === (await digestAt(fd, boundary.size))
            : boundary.size < size || boundary.mtime === mtimeMs)
            ? boundary.size
            : 0;
        const start = Math.max(floor, size - readSize);
        if (start === size)
          return {
            size,
            ino,
            mtime: mtimeMs,
            digest: size ? boundary?.digest : undefined,
          };
        const clipped = start > floor;
        const block = await readLogBytes(fd, clipped ? start - 1 : start, size);
        const tail = clipped ? block.subarray(1) : block;
        const cutLine = clipped && block[0] !== 10;
        const first = cutLine ? tail.indexOf(10) + 1 : 0;
        if (cutLine && !first)
          return {
            size,
            ino,
            mtime: mtimeMs,
            digest: await digestAt(fd, size),
            cutLine: true,
          };
        let index = tail.lastIndexOf(marker, "utf8");
        // Check before slicing off the prefix that identifies a chat line.
        while (index > 0) {
          const lineStart = tail.lastIndexOf(10, index - 1) + 1;
          if (!LogParser.isClientChat(tail.toString("utf8", lineStart, index)))
            break;
          index = lineStart
            ? tail.lastIndexOf(marker, lineStart - 1, "utf8")
            : -1;
        }
        const offset =
          index >= first ? start + index : boundary ? start + first : size;
        return {
          size: offset,
          ino,
          mtime: mtimeMs,
          digest: await digestAt(fd, offset),
        };
      } finally {
        await fd.close();
      }
    } catch {
      // The current client can create the log after its process appears.
      try {
        const { size, ino, mtimeMs } = await fs.stat(logPath);
        return { size, ino, mtime: mtimeMs };
      } catch {
        return { size: 0, ino: 0, mtime: 0 };
      }
    }
  }

  /**
   * Extracts Web Root URL from a log line
   */
  public static extractWebRoot(line: string): string | null {
    if (line.includes("Backup Web root:")) return null;
    const match = line.match(/Web root: (https?:\/\/[^\s]+)/);
    return match ? match[1] : null;
  }

  /**
   * Extracts Backup Web Root URL from a log line
   */
  public static extractBackupWebRoot(line: string): string | null {
    const match = line.match(/Backup Web root: (https?:\/\/[^\s]+)/);
    return match ? match[1] : null;
  }

  /** Prefer the primary server, but never borrow one from an older session
   * when only the backup URL was recorded for the latest patch. */
  public static latestWebRoot(log: string, marker: string): string | null {
    const lines = log.split("\n");
    let fallback: string | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (LogParser.isClientChat(line)) continue;
      if (fallback && line.includes(marker)) break;
      const primary = LogParser.extractWebRoot(line);
      if (primary) return primary;
      fallback ??= LogParser.extractBackupWebRoot(line);
    }
    return fallback;
  }

  /**
   * Extracts Version string from a Web Root URL
   */
  public static extractVersion(webRoot: string): string {
    const version = webRoot.match(patchSegment)?.[1];
    return version && isPatchRevision(version) ? version : "unknown";
  }

  // Legacy mirrors without a revision can still serve files.
  public static hasInvalidRevision(
    root: string,
    version = LogParser.extractVersion(root),
  ) {
    return version === "unknown" && root.includes("/patch/");
  }

  /**
   * Extracts PID from a log line
   */
  public static extractPid(line: string): string | null {
    const pidRegex = /\[(?:INFO|WARN|ERROR|DEBUG|CRIT)\s+Client\s+(\d+)\]/;
    const match = line.match(pidRegex);
    return match ? match[1] : null;
  }

  /**
   * Extracts a filename to download from a log line
   */
  public static extractFileToDownload(
    line: string,
    profile: GameServiceProfile,
  ): string | null {
    const queuePattern = "Queue file to download:";
    if (!line.includes(queuePattern)) return null;

    const parts = line.split(queuePattern);
    if (parts.length <= 1) return null;

    const f = parts[1].trim();
    if (!f || f.includes(" ")) return null;

    const isExtMatch = /\.(exe|dat|bundle|dll)$/i.test(f);
    const isEssential = profile.essentialExecutables.includes(f);

    return isExtMatch || isEssential ? f : null;
  }

  /**
   * Replaces the version part in a Web Root URL with a new version
   */
  public static replaceVersion(webRoot: string, newVersion: string): string {
    const version = newVersion.trim();
    if (
      !isPatchRevision(version) ||
      LogParser.extractVersion(webRoot) === "unknown"
    )
      throw new Error("복구 대상 버전과 패치 주소를 확인해 주세요.");
    return webRoot.replace(patchSegment, "/patch/" + version);
  }

  /**
   * Checks if a log line indicates patch check completion (preparing to actual patch/game)
   */
  public static isPatchCheckComplete(line: string): boolean {
    return line.includes("Finished checking files");
  }

  /**
   * Extracts startup time (seconds) from a log line if it marks game startup
   */
  public static extractStartupTime(line: string): number | null {
    const match = line.match(/\[STARTUP\] Game in ([\d.]+) seconds/);
    return match ? parseFloat(match[1]) : null;
  }

  public static compareVersions = compareVersions;
}
