import fs from "node:fs/promises";

import { digestAt, readLogBytes, type LogCursor } from "./log-cursor";
import { compareVersions, isPatchRevision } from "../../shared/version";
import { GameServiceProfile } from "../config/GameServiceProfiles";

export class LogParser {
  // Client logs include player messages. A quoted patch line is not a
  // session boundary, a download instruction or a startup notification.
  public static isClientChat(line: string) {
    return /\[INFO Client(?: \d+)?\][ \t]*(?:[#$%&!@]|\[Chat\]|(?:<[^>\r\n]*>[ \t]*)?[\p{L}\p{N}_-]+:\s)/iu.test(
      line,
    );
  }

  /**
   * Reads the last N bytes of a file as a string.
   */
  public static async readLastPart(
    logPath: string,
    readSize: number = 2 * 1024 * 1024,
    requireReadable = false,
  ): Promise<string> {
    try {
      const stats = await fs.stat(logPath);
      const totalSize = stats.size;
      const startPos = Math.max(0, totalSize - readSize);
      const length = totalSize - startPos;

      if (length <= 0) return "";

      const buffer = Buffer.alloc(length);
      const fd = await fs.open(logPath, "r");
      try {
        const { bytesRead } = await fd.read(buffer, 0, length, startPos);
        return buffer.toString("utf8", 0, bytesRead);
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
            ? boundary.digest === await digestAt(fd, boundary.size)
            : boundary.size < size || boundary.mtime === mtimeMs)
            ? boundary.size
            : 0;
        const start = Math.max(floor, size - readSize);
        if (start === size)
          return { size, ino, mtime: mtimeMs, digest: size ? boundary?.digest : undefined };
        const tail = await readLogBytes(fd, start, size);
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
        const offset = index >= 0 ? start + index : boundary ? start : size;
        return { size: offset, ino, mtime: mtimeMs, digest: await digestAt(fd, offset) };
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
    const match = webRoot.match(/\/patch\/([\d.]+)\/?/);
    return match && match[1] ? match[1] : "unknown";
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

    const isExtMatch =
      f.endsWith(".exe") ||
      f.endsWith(".dat") ||
      f.endsWith(".bundle") ||
      f.endsWith(".dll");
    const isEssential = profile.essentialExecutables.includes(f);

    return isExtMatch || isEssential ? f : null;
  }

  /**
   * Replaces the version part in a Web Root URL with a new version
   */
  public static replaceVersion(webRoot: string, newVersion: string): string {
    const version = newVersion.trim();
    const segment = /\/patch\/\d+(?:\.\d+)*(?=\/|$)/;
    if (!isPatchRevision(version) || !segment.test(webRoot))
      throw new Error("복구 대상 버전과 패치 주소를 확인해 주세요.");
    return webRoot.replace(segment, "/patch/" + version);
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
