import * as fs from "node:fs/promises";
import path from "node:path";

import { isConnectionDetail } from "./connection-summary";
import {
  completeLogStart,
  readScriptLog,
  startScriptLog,
  stopScriptLog,
  storageSuffix,
  type ScriptLog,
} from "./script-log";
import { digestAt, logDigest, readLogBytes, type LogCursor } from "../utils/log-cursor";
import { LogParser } from "../utils/LogParser";

export function kst(ms: number) {
  return new Date(ms + 9 * 3600000)
    .toISOString()
    .slice(0, 23)
    .replace("T", " ");
}
export function logTimeKst(raw: string) {
  return raw.replace(
    /^(\[?)(\d{4}[-/]\d\d[-/]\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?/,
    (full, left, date, time, zone) => {
      const value = Date.parse(
        date.replace(/\//g, "-") + "T" + time + (zone ?? ""),
      );
      return Number.isFinite(value) ? left + kst(value) : full;
    },
  );
}
export async function amdOnly() {
  try {
    const root = "Z:\\sys\\class\\drm";
    const cards = (await fs.readdir(root)).filter((name) =>
      /^card\d+$/.test(name),
    );
    const vendors = await Promise.all(
      cards.map((name) =>
        fs.readFile(path.win32.join(root, name, "device", "vendor"), "utf8"),
      ),
    );
    return (
      vendors.length > 0 &&
      vendors.every((v) => v.trim().toLowerCase() === "0x1002")
    );
  } catch {
    return false;
  }
}
// OptiScaler writes local clock times without a date. Anchor the last
// sample to file modification time and walk backwards across midnight.
export function optWindow(text: string, from: number, mtime: number) {
  if (mtime < from || mtime > Date.now() + 2000) return "";
  const rows = text.split(/\r?\n/);
  let end = mtime,
    seen = false;
  const result: string[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].match(/^\[?(\d\d):(\d\d):(\d\d)\.(\d{3})\d*\]?/);
    if (!m) continue;
    const d = new Date(end);
    d.setHours(+m[1], +m[2], +m[3], +m[4]);
    if (d.getTime() > end + 1000) d.setDate(d.getDate() - 1);
    if (!seen && Math.abs(d.getTime() - mtime) > 30000) return "";
    if (d.getTime() < from) break;
    seen = true;
    end = d.getTime();
    result.push(new Date(end).toISOString() + " " + rows[i].slice(m[0].length));
  }
  return result.reverse().join("\n");
}
const started = Date.now();
type Marks = Map<string, LogCursor & { from: number; end?: LogCursor }>;
const key = (file: string) => path.normalize(file).toLowerCase();
async function mark(file: string, marks: Marks) {
  const from = Date.now();
  try {
    const fd = await fs.open(file, "r");
    try {
      const stat = await fd.stat();
      if (!stat.isFile()) return;
      marks.set(key(file), {
        from,
        size: stat.size,
        ino: stat.ino,
        mtime: stat.mtimeMs,
        digest: /OptiScaler\.log$/i.test(file) ? undefined : await digestAt(fd, stat.size),
      });
    } finally {
      await fd.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      marks.set(key(file), { size: 0, ino: 0, mtime: 0, from });
    else marks.delete(key(file));
  }
}
// A busy zone may push the entire login out of the tail. Read only the
// start of this attempt, on demand. Never stitch events across a missing gap.
async function readLoginStart(
  file: string,
  offset: number,
  size: number,
  ino: number,
  endDigest: string,
) {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (stat.ino !== ino || stat.size < size || !stat.isFile()) return "";
    if ((await digestAt(handle, size)) !== endDigest) return "";
    const buf = await readLogBytes(
      handle,
      Math.max(0, offset - 1),
      Math.min(offset + 64 * 1024, size),
    );
    const end = buf.lastIndexOf(10);
    return end < 0 ? "" : completeLogStart(buf.toString("utf8", 0, end), offset > 0);
  } finally {
    await handle.close();
  }
}
export async function readSession(file: string, game: string, channel: string) {
  const run = latest.get(game + "/" + channel);
  const before = run?.marks.get(key(file));
  const max = 256 * 1024;
  if (!before) {
    if (pending.has(game + "/" + channel))
      return { label: "게임 시작 전", text: "" };
    if (run)
      return { label: "해당 실행의 로그 경로 미확인", text: "" };
    if ([...latest.values()].some((run) => run.marks.has(key(file))))
      return { label: "다른 실행의 파일", text: "" };
    const stat = await fs.stat(file).catch(() => null);
    const text = await LogParser.readLastPart(file, max).catch(() => "");
    return {
      label: stat && stat.mtimeMs < started ? "이전 실행" : "시점 미확인",
      text,
    };
  }
  const offset = before.size;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return { label: "로그 읽기 실패", text: "" };
    const end = before.end;
    if (
      end &&
      (end.ino !== stat.ino ||
        end.size > stat.size ||
        (end.size === stat.size && end.mtime !== stat.mtimeMs))
    )
      return { label: "로그 교체 · 범위 미확인", text: "" };
    const size = end?.size ?? stat.size;
    // Client.txt may be the fallback for Kakao and the primary GGG log.
    // Never use the tail of a newer client to explain an older launch.
    if (end && end.size < stat.size && /OptiScaler\.log$/i.test(file))
      return { label: "다른 실행의 파일", text: "" };
    if (end?.digest && (await digestAt(handle, size)) !== end.digest)
      return { label: "로그 교체 · 범위 미확인", text: "" };
    const replaced = size < offset || (!!before.ino && stat.ino !== before.ino) ||
      (!!before.digest && (await digestAt(handle, offset)) !== before.digest);
    const closed = end && end.size < stat.size;
    if (closed && replaced) return { label: "다른 실행의 파일", text: "" };
    const opti = /OptiScaler\.log$/i.test(file) && size > 0;
    if (!replaced && size === offset && (!opti || stat.mtimeMs === before.mtime))
      return { label: "이번 실행", text: "" };
    const start = Math.max(opti || replaced ? 0 : offset, size - max);
    const buffer = await readLogBytes(handle, Math.max(0, start - 1), size);
    const text = completeLogStart(buffer.toString("utf8"), start > 0);
    if (opti) {
      const recent = optWindow(text, before.from, stat.mtimeMs);
      if (recent) return { label: "이번 실행 (KST)", text: recent };
      return { label: "시점 미확인 · 원본 시각", text };
    }
    if (replaced) return { label: "로그 교체 · 시점 미확인", text };
    const truncated = size - offset > max;
    const endDigest = truncated ? logDigest(buffer) : "";
    const scope = closed ? "이번 실행 · 다른 실행 시작 전까지" : "이번 실행 이후";
    return {
      label: truncated ? scope + " · 최근 256KiB" : scope,
      text,
      loginStart: truncated
        ? () => readLoginStart(file, offset, size, stat.ino, endDigest).catch(() => "")
        : undefined,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { label: "이번 실행 · 로그 파일 없음", text: "" };
    if (code === "EPERM" || code === "EACCES")
      return { label: "로그 읽기 실패 · 접근 거부", text: "" };
    return { label: "로그 읽기 실패", text: "" };
  } finally {
    await handle?.close().catch(() => {});
  }
}
type Run = {
  dir: string;
  marks: Marks;
  script?: ScriptLog;
  clients: Set<number>;
  detected?: number;
  ended?: number;
  time: number;
  settings: string;
  fsr?: boolean;
  proton?: string;
  storage?: string;
};
const latest = new Map<string, Run>();
const pending = new Set<string>();
function findRun(dir: string | null, game: string, channel: string) {
  const run = latest.get(game + "/" + channel);
  return run && dir && key(run.dir) === key(dir) ? run : undefined;
}
export function runFsrEnabled(dir: string | null, game: string, channel: string) {
  return findRun(dir, game, channel)?.fsr;
}
export function observeClient(
  game: string,
  channel: string,
  pid: number,
  starting: boolean,
) {
  const run = latest.get(game + "/" + channel);
  if (!run) return;
  const now = Date.now();
  if (starting) {
    // The small bootstrap process may exit before the full game is observed.
    if (run === scriptRun && run.script) run.script.end = undefined;
    if (run.ended !== undefined && now - run.ended > 3000) run.detected = now;
    run.detected ??= now;
    run.ended = undefined;
    run.clients.add(pid);
  } else if (run.clients.delete(pid) && run.clients.size === 0) {
    run.ended = now;
    if (run.script) stopScriptLog(run.script);
  }
}
const seconds = (ms: number) => (Math.max(ms, 0) / 1000).toFixed(1) + "초";
export function clientSummary(
  dir: string | null,
  game: string,
  channel: string,
  currentLog: string,
) {
  const run = findRun(dir, game, channel);
  if (!run)
    return pending.has(game + "/" + channel)
      ? "실행 준비 중 또는 게임 시작 전 중단"
      : "이번 런처에서 실행 요청 없음";
  if (run.detected === undefined)
    return "실행 요청 있음 · 게임 프로세스 감지 기록 없음";
  const time =
    "요청→프로세스 감지 " +
    seconds(run.detected - run.time) +
    " · 감지 유지 " +
    seconds((run.ended ?? Date.now()) - run.detected);
  if (run.ended === undefined) return "게임 실행 중 · " + time;
  const elapsed = Date.now() - run.ended;
  const hints = currentLog
    .split(/\r?\n/)
    .slice(-80)
    .filter(
      (line) =>
        !/@|chat|whisper|guild/i.test(line) &&
        !LogParser.isClientChat(line) &&
        !isConnectionDetail(line),
    );
  const crash = hints.some((line) =>
    /EXCEPTION_ACCESS_VIOLATION|unhandled exception|crash dump (?:written|saved)|fatal exception|segmentation fault|0xc0000005|0xc0000135/i.test(
      line,
    ),
  );
  const user = hints.some((line) =>
    /\b(?:exit requested by user|user requested (?:exit|shutdown)|quit requested by user)\b/i.test(
      line,
    ),
  );
  const graceful = hints.some((line) =>
    /\[INFO Client(?: \d+)?\]\s+Closing game gracefully[.]?\s*$/i.test(line),
  );
  const reason =
    elapsed < 3000
      ? "종료 확인 중"
      : crash && (user || graceful)
        ? "종료 단서 혼재"
        : crash
          ? "충돌 의심 (예외 기록)"
          : user
            ? "사용자 종료 요청 기록 있음"
            : graceful
              ? "정상 종료 절차 확인 (Closing game gracefully)"
              : "종료 원인 미확인";
  const quick =
    elapsed >= 3000 && !user && !graceful && run.ended - run.detected < 30000;
  return (
    time +
    (quick ? " · 30초 이내 종료 (원인 확인 필요)" : "") +
    "\n종료 감지 " +
    kst(run.ended) +
    " KST · " +
    reason
  );
}

let scriptRun: Run | undefined;
// Authentication or path validation can fail before beginReportRun. Do not
// show a previous successful launch alongside that new attempt's error.
export function requestReportRun(game: string, channel: string) {
  if (scriptRun?.script) stopScriptLog(scriptRun.script);
  scriptRun = undefined;
  pending.add(game + "/" + channel);
  latest.delete(game + "/" + channel);
}
export function currentScriptRun(
  dir: string | null,
  game: string,
  channel: string,
) {
  return !!scriptRun && findRun(dir, game, channel) === scriptRun;
}
// Reuse the launch-time byte boundary, including when a new client replaces
// the patch bootstrapper. Never feed yesterday's patch completion to today's task.
export function patchLogBoundary(
  dir: string,
  game: string,
  channel: string,
  file: string,
) {
  const run = findRun(dir, game, channel);
  return run === scriptRun ? run?.marks.get(key(file)) : undefined;
}
export function reportScript(
  dir: string | null,
  game: string,
  channel: string,
) {
  return readScriptLog(findRun(dir, game, channel)?.script);
}
const gameLogs = ["logs/KakaoClient.txt", "logs/Client.txt", "OptiScaler.log"];
function scriptPath() {
  const base = process.env.POE_LAUNCHER_BASE;
  return base?.startsWith("/")
    ? path.win32.join("Z:" + base, "launcher.log")
    : undefined;
}
export async function beginReportRun(
  dir: string,
  game: string,
  channel: string,
  scriptFile = scriptPath(),
) {
  const run: Run = {
    dir,
    marks: new Map(),
    script: scriptFile
      ? startScriptLog(scriptRun?.script, scriptFile)
      : undefined,
    clients: new Set(),
    time: Date.now(),
    settings: "실행 준비 중 또는 중단",
  };
  scriptRun = run;
  pending.delete(game + "/" + channel);
  latest.set(game + "/" + channel, run);
  const shared = [...latest.values()].filter(
    (prior) => prior !== run && key(prior.dir) === key(dir),
  );
  await Promise.all([
    run.script?.start,
    ...gameLogs.map((name) => mark(path.join(dir, name), run.marks)),
  ]);
  if (scriptRun !== run) return;
  // Keep the previous run bounded even when two services share Client.txt.
  for (const prior of shared) {
    for (const [file, mark] of prior.marks) {
      if (mark.end) continue;
      const close = run.marks.get(file);
      if (!close) prior.marks.delete(file);
      else
        mark.end = {
          size: close.size,
          ino: close.ino,
          mtime: close.mtime,
          digest: close.digest,
        };
    }
  }
}
export function recordRun(
  dir: string,
  game: string,
  channel: string,
  env: NodeJS.ProcessEnv,
  profile = "",
  helper?: string,
  trial = "normal",
  fileCacheRequested = false,
) {
  const run = findRun(dir, game, channel);
  if (!run) return;
  run.proton = env.POE_PROTON_PATH;
  if (helper?.startsWith("/"))
    run.storage = path.win32.normalize("Z:" + helper + storageSuffix(game));
  const cache = fileCacheRequested
    ? "\n그래픽 캐시 파일 방식 요청 (--no-lmdb)"
    : "";
  if (channel === "GGG") {
    run.settings = "GGG 직접 실행 · 별도 프로필 미전달" + cache;
    return;
  }
  const fg =
    env.ENABLE_MAKO === "1" ? "MAKO" : env.LSFGVK_PROFILE ? "LSFG-VK" : "OFF";
  const dxgi = (env.WINEDLLOVERRIDES ?? "")
    .split(";")
    .find((x) => x.startsWith("dxgi="));
  const fsr =
    game === "POE1"
      ? "해당 없음"
      : dxgi === "dxgi=n,b"
        ? "ON"
        : dxgi === "dxgi=b"
          ? "패치 중 분리"
          : "OFF";
  run.fsr = fsr === "ON";
  const options = profile
    .split("\n")
    .filter((x) =>
      /^(?:multiplier|performance_mode|flow_scale|frame_generation_model|mako_fg_mode|anti_lag|adaptive|target_fps|base_fps_cap|swapchain_image_count_compatibility|preserve_swapchain_image_count|pacing) = (?:\d{1,3}(?:\.\d+)?|true|false|"mako-fg"|"performance"|"none")$/.test(
        x,
      ),
    )
    .map((x) => x.replace(" = ", "="));
  run.settings =
    (trial === "normal" ? "" : "OptiScaler 테스트 " + trial + " · ") +
    fg +
    " / FSR " +
    fsr +
    (options.length ? "\n" + options.join(" ") : "") +
    cache;
}
const readHost = async (file: string) =>
  fs.readFile(path.win32.normalize("Z:" + file), "utf8").catch(() => "");
export function osLabel(host: string, runtime: string) {
  for (const source of [host, runtime]) {
    const id = source
      .match(/^ID=["']?(steamos|bazzite|arch|fedora|ubuntu)["']?\s*$/im)?.[1]
      .toLowerCase();
    if (!id) continue;
    const version = source.match(
      /^VERSION_ID=["']?([0-9.]{1,16})["']?\s*$/m,
    )?.[1];
    return (
      (({ steamos: "SteamOS", bazzite: "Bazzite" } as Record<string, string>)[
        id
      ] ?? id) + (version ? " " + version : "")
    );
  }
  return "OS 미확인";
}
export function mountedFormat(
  dir: string,
  prefix: string,
  table: string,
  modeOnly = false,
) {
  const win = path.win32.normalize(dir).replace(/\\/g, "/");
  const location = /^z:\//i.test(win)
    ? win.slice(2)
    : /^c:\//i.test(win) && prefix.startsWith("/")
      ? path.posix.join(prefix, "pfx/drive_c", win.slice(3))
      : "";
  if (!location) return "미확인";
  let mode = "미확인";
  let best = "",
    format = "미확인";
  for (const row of table.split("\n")) {
    const mount = row
      .split(" ", 6)[4]
      ?.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
    if (
      !mount ||
      mount.length < best.length ||
      !(mount === "/" || location === mount || location.startsWith(mount + "/"))
    )
      continue;
    best = mount;
    const opts = row.split(" ", 6)[5]?.split(",");
    mode = opts?.includes("ro") ? "ro" : opts?.includes("rw") ? "rw" : "미확인";
    const type = row.split(" - ")[1]?.split(" ")[0] ?? "";
    format =
      /^(ext[234]|btrfs|ntfs3?|exfat|fuseblk|vfat|xfs|zfs|f2fs|fuse\.ntfs-3g)$/i.test(
        type,
      )
        ? type
        : "미확인";
  }
  return modeOnly ? mode : format;
}
export async function environment(
  dir: string | null,
  game: string,
  channel: string,
) {
  const run = findRun(dir, game, channel);
  const proton = run?.proton ?? process.env.POE_PROTON_PATH ?? "";
  const [model, host, runtime, mounts, version, space] = await Promise.all([
    readHost("/sys/class/dmi/id/product_name"),
    readHost("/run/host/etc/os-release"),
    readHost("/etc/os-release"),
    dir ? readHost("/proc/self/mountinfo") : "",
    proton.endsWith("/proton")
      ? readHost(path.posix.join(path.posix.dirname(proton), "version"))
      : "",
    dir ? fs.statfs(dir).catch(() => null) : null,
  ]);
  const device =
    (
      {
        galileo: "Steam Deck OLED",
        jupiter: "Steam Deck LCD",
        "steam deck": "Steam Deck",
      } as Record<string, string>
    )[model.trim().toLowerCase()] ??
    (/^[0-9A-Z]{4}$/.test(model.trim())
      ? "모델 " + model.trim()
      : "기기 미확인");
  const system = osLabel(host, runtime);
  const tool =
    version.match(
      /\b(?:ge-)?proton[- ]?(?:experimental|hotfix|[\d.-]+[a-z]?)/i,
    )?.[0] ??
    proton.match(
      /\/((?:GE-)?Proton[- ]?(?:Experimental|Hotfix|[\d.-]+))\/proton$/i,
    )?.[1] ??
    "미확인";
  let format = mountedFormat(
    dir ?? "",
    process.env.STEAM_COMPAT_DATA_PATH ?? "",
    mounts,
  );
  if (run?.storage) {
    try {
      const info = await fs.stat(run.storage);
      if (info.mtimeMs >= run.time - 1000 && info.size <= 64) {
        const value = (await fs.readFile(run.storage, "utf8")).trim();
        if (
          /^(?:ext[234]|ext2\/ext3|btrfs|xfs|ntfs3?|exfat|fuseblk|fuse|vfat|overlay|zfs)$/i.test(
            value,
          )
        )
          format = value;
      }
    } catch {
      /* optional */
    }
  }
  return [
    device + " / " + system + " / Proton 정보 " + tool,
    "Proton prefix " +
      (process.env.STEAM_COMPAT_DATA_PATH?.startsWith("/")
        ? mountedFormat(
            "Z:" + process.env.STEAM_COMPAT_DATA_PATH + "/pfx",
            "",
            mounts,
          )
        : "미확인"),
    "게임 파티션 " +
      format +
      " · 마운트 " +
      mountedFormat(
        dir ?? "",
        process.env.STEAM_COMPAT_DATA_PATH ?? "",
        mounts,
        true,
      ) +
      " · 여유 " +
      (space && space.blocks > 0
        ? ((space.bavail * space.bsize) / 2 ** 30).toFixed(1) + " GiB"
        : "미확인"),
    run
      ? "최근 실행 요청 " +
        kst(run.time) +
        " KST" +
        "\n전달 설정 (작동 여부 별도) " +
        run.settings
      : pending.has(game + "/" + channel)
        ? "게임 실행 준비 단계"
        : "이번 런처에서 실행 요청 기록 없음",
  ].join("\n");
}
