import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { connectionSummary, isConnectionDetail } from "./connection-summary";
import { lastFailures, storageSummary, findingRows } from "./failure-report";
import { accountSummary } from "./kakao-login";
import {
  loginErrorExcerpt,
  safeLaunchError,
  type LaunchPreparation,
} from "./launch-preparation";
import { makoEvidence, optiEvidence } from "./opti-diagnostics";
import {
  readSession,
  reportScript,
  requestReportRun,
  runFsrEnabled,
  clientSummary,
  environment,
  kst,
  logTimeKst,
  amdOnly,
} from "./report-session";
import { kakaoArguments } from "../../shared/report-description";
import { getLogHistory } from "../utils/logger";
import { LogParser } from "../utils/LogParser";

const signals: [RegExp, string][] = [
  [/Sharing violation|error 32\b/i, "파일 잠금 (32)"],
  [/Failed writing received data/i, "패치 데이터 쓰기 실패"],
  [/D3D12Core\.dll/i, "D3D12Core.dll"],
  [/ENOSPC|EDQUOT|disk full/i, "공간 부족"],
  [/EACCES|EPERM|EROFS|access denied/i, "파일 접근 거부 또는 읽기 전용"],
  [/ENOENT/i, "파일 없음"],
  [/Finished checking files/i, "파일 검사 완료"],
  [/Queue file to download/i, "다운로드 대기"],
  [/Failed to spawn/i, "프로세스 시작 실패"],
  [/timeout|timed out|지연이 발생/i, "시간 초과"],
  [/Failed to load image/i, "이미지 로딩 실패"],
  [/Device lost|DEVICE_REMOVED/i, "그래픽 장치 오류"],
  [/Upscaling done: true/i, "업스케일링 성공"],
  [/Upscaling done: false/i, "업스케일링 실패"],
  [/\[CRIT\b|fatal error\b/i, "치명적 오류"],
  [/\[ERROR\b|\[E\]/i, "오류"],
];
export function summarize(text: string) {
  if (!text.trim()) return "기록 없음";
  const events: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (
      /Renderer is ready to receive fatal errors|Flushing fatal error buffer/i.test(
        line,
      )
    )
      continue;
    const labels = signals.filter(([re]) => re.test(line)).map(([, s]) => s);
    if (!labels.length) continue;
    const label = labels.join(", ");
    if (events.at(-1) !== label) events.push(label);
  }
  return events.slice(-12).join("\n") || "분류된 이벤트 없음";
}
export { cleanDescription } from "../../shared/report-description";
export { safeLaunchError };

// Extract only diagnostic fields. Never forward arbitrary log lines or command arguments.
const diagnostic =
  /\b(?:EACCES|EPERM|EROFS|ENOSPC|ENOENT|EDQUOT|EBUSY|EIO|ECONNRESET|ETIMEDOUT|ERR_[A-Z_]{3,38}|DXGI_ERROR_[A-Z_]{3,38}|VK_ERROR_[A-Z_]{3,38}|TypeError|ReferenceError|RangeError|SyntaxError|UnhandledPromiseRejection|uncaughtException|unhandledRejection|Sharing violation|access denied|permission denied|read-only file system|no space left on device|Failed writing received data|Failure writing output to destination|Failed to spawn|Failed to load image|Failed to create tray icon|Failed to connect|unexpected disconnection|Device lost|fatal error|Cannot read properties of undefined|Cannot read properties of null|(?:exit code|error code|error|HRESULT|status|code)[ :=#]{1,5}(?:0x[\da-f]{1,8}|-?\d{1,6})|0x[\da-f]{8}|KAKAO_AUTOMATION_FAILURE)\b/gi;
const component =
  /\b(?:D3D12Core|d3d12|dxgi|d3d11|version|winmm|OptiScaler|amd_fidelityfx_[a-z0-9_]{1,24}|vulkan-1)\.dll\b|\b(?:PathOfExile(?:2)?(?:_x64)?(?:_KG)?\.exe|Content\.ggpk|KakaoClient\.txt|Client\.txt|main\.js:\d{1,7}:\d{1,7}|preload\.js:\d{1,7}:\d{1,7}|Proton|MAKO|LSFG-VK|OptiScaler|Vulkan|DirectX ?1[12]|DX1[12]|FSR[234]?|CreateFile|WriteFile|rename|unlink|mkdir|spawn|open|patching|downloading|connecting|initializing|started|finished|exited|launcher|automation|game window|tray|patchmanager)\b/gi;

export function trace(text: string, limit: number) {
  const rows: {
    value: string;
    important: boolean;
    key: string;
    count: number;
    first: string;
  }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.slice(0, 4096);
    if (
      /\b(?:chat|whisper|guild|party|password|cookie|authorization|bearer|token|sessionid)\b|@From|@To/i.test(
        line,
      )
    )
      continue;
    if (
      /Renderer is ready to receive fatal errors|Flushing fatal error buffer/i.test(
        line,
      )
    )
      continue;
    const labels = signals
      .filter(([re]) => re.test(line))
      .map(([, name]) => name);
    const codes = line.match(diagnostic) ?? [];
    const fields = line.match(component) ?? [];
    if (!labels.length && !codes.length && !fields.length) continue;
    const time = line.match(
      /^\s*\[?((?:\d{4}[-/]\d\d[-/]\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d{1,3})?Z?)/,
    )?.[1];
    if (
      !labels.length &&
      !codes.length &&
      fields.every((f) =>
        /^(launcher|open|mako|lsfg-vk|proton|optiscaler|tray)$/i.test(f),
      )
    )
      continue;
    const parts = [...codes, ...fields, ...labels];
    const detail = parts
      .filter(
        (x, i) =>
          parts.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i,
      )
      .join(" · ");
    const key = detail.toLowerCase();
    const first = time ?? "시간 미상";
    const last = rows.at(-1);
    if (last?.key === key) {
      last.count++;
      const range =
        time && time !== last.first ? last.first + " ~ " + time : last.first;
      last.value =
        range + " " + detail.slice(0, 120) + " (" + last.count + "회)";
      continue;
    }
    const value = (first + " " + detail).slice(0, 180);
    rows.push({
      value,
      key,
      count: 1,
      first,
      important:
        !!codes.length ||
        labels.some(
          (x) =>
            !["파일 검사 완료", "다운로드 대기", "업스케일링 성공"].includes(x),
        ),
    });
  }
  if (!rows.length)
    return text.trim() ? "인식된 진단 항목 없음" : "로그 없음 또는 읽기 실패";
  const chosen = new Set<number>();
  let remaining = limit;
  function add(i: number) {
    if (i < 0 || i >= rows.length || chosen.has(i)) return;
    const cost = rows[i].value.length + 1;
    if (cost <= remaining) {
      chosen.add(i);
      remaining -= cost;
    }
  }
  for (let i = rows.length - 1; i >= 0 && remaining > 12; i--) {
    if (rows[i].important) {
      add(i);
      add(i + 1);
      add(i - 1);
    }
  }
  for (let i = rows.length - 1; i >= 0 && remaining > 12; i--) add(i);
  return [...chosen]
    .sort((a, b) => a - b)
    .map((i) => rows[i].value)
    .join("\n");
}

// Suppress chat, identities, credentials and command lines before selecting context.
const privateLine =
  /@(?:From|To)|채팅|귓속말|비밀번호|계정|토큰|비밀|인증정보|캐릭터명|닉네임|사용자명|password|passwd|secret["']?\s*[:=]|(?:access|refresh)[_-]?key|(?:^|\s)(?:user|login|profile|owner|name)\s+["']?[\p{L}\p{N}_-]+|(?:^|\s)--(?:auth|user|login)|(?:^|\s)\S+[?&]\w+=|cookie|authorization|bearer|token|sessionid|usercode|api[_-]?key|webhook|--kakao|command.line|launch.args|(?:^|[^\w])(?:chat|whisper|guild|party|account|username|user[_ -]?id|display[_ -]?name|character|nickname|steam[_ -]?id|email|player|login name|session)\b|(?:^|[\] ])\s*[#$%&!@][^\s]+:|(?:^|\])\s*<[^>]+>\s*[^:]+:/iu;
const stamp =
  /^\s*\[?(?:\d{4}[-/]\d\d[-/]\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d{1,3})?Z?\]?\s*/;
const privateField =
  /(?:^|[^\w])(?:name|uid|owner|profile|email|nickname|display[_ -]?name|(?:user|account)(?:[_ -]?(?:id|name))?|(?:steam|kakao|login)[_ -]?id|steam[_ -]?id64|phone(?:[_ -]?number)?|전화번호|연락처|이름|성명|이메일|계정|닉네임|아이디|캐릭터명)["']?\s*[:=：]/i;
const privateCode =
  /(?:^|[^\w])(?:[mht]?otp|pin|2fa|mfa|pwd|(?:auth|security|verification|one[_ -]?time)[_ -]?code|(?:보안|일회용)\s*(?:번호|코드)|비번|암호)(?=[\s"'\]:=：\d０-９]|$)/i;
const foldedHeader =
  /(?:authorization|cookie|password|passwd|api[_-]?key|token|secret|user[_ -]?code|session[_ -]?id|비밀번호|토큰|인증\s*(?:코드|번호|정보)|사용자\s*코드|세션\s*(?:id|아이디))["']?\s*[:=：]/i;
const skipPowerShell =
  /PowerShell is not available in this Wine\/Proton \(Steam Deck\) environment; the command was skipped\./i;
const failure =
  /\[(?:crit|error|fatal|e)\b|\b(?:error|exception|failed|failure|denied|violation|timeout|enospc|eacces|eperm|enoent|erofs|eio|ebusy|fatal|typeerror|referenceerror|device lost|disconnected|timed out)\b|오류|실패|지연이 발생|upscaling done: false/i;
const knownFile =
  /\b(?:(?:D3D12Core|d3d12|dxgi|d3d11|version|winmm|OptiScaler|vulkan-1|amd_fidelityfx_upscaler)\.dll|PathOfExile(?:2)?(?:_x64)?(?:_KG)?\.exe|Content\.ggpk|KakaoClient\.txt|Client\.txt|(?:main|preload)\.js(?::\d{1,7}:\d{1,7})?|gameoverlayrenderer\.so|lib(?:mako|lsfg-vk|vulkan|steam_api)\.so)\b/i;
function hideLocation(path: string) {
  const file = path.split(/[?#]/)[0].match(knownFile);
  return file ? "[…]/" + file[0] : "[…]";
}
function maskedLine(raw: string) {
  const line = stripVTControlCharacters(raw.slice(0, 4096))
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Cc}/gu, " ");
  if (skipPowerShell.test(line))
    return "안내: Wine/Proton 환경에서 PowerShell 명령 생략";
  if (LogParser.isClientChat(line) || isConnectionDetail(line)) return "";
  const time = line.match(stamp)?.[0] ?? "";
  const login = loginErrorExcerpt(line);
  if (login && !kakaoArguments.test(line)) return time + "[인증] " + login;
  if (
    privateLine.test(line) ||
    privateField.test(line) ||
    privateCode.test(line) ||
    kakaoArguments.test(line) ||
    /user[_ -]?code|사용자\s*코드|인증|로그인|세션|실명|아이디|session[_ -]?id|\b(?:authentication|login|sign[ -]?in)\b/i.test(
      line,
    ) ||
    /ready to receive fatal errors|flushing fatal error buffer|no errors?\b|error count: 0/i.test(
      line,
    )
  )
    return "";
  let msg = line
    .slice(time.length)
    .replace(
      /\b[a-z][a-z0-9+.-]{1,15}(?::\/\/|%3a%2f%2f)[^\s'"]+/gi,
      hideLocation,
    )
    .replace(
      /(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|run|var|tmp|mnt|media|users|opt|usr|app|root|steam|storage)\/)[^'"\r\n]*?(?:\.(?:exe|dll|ggpk|so|js|txt|log)\b(?::\d+:\d+)?(?=[\s),:]|$)|(?=['"]|$))/gi,
      hideLocation,
    )
    .replace(/(?:^|\s)(?:\/|\.{1,2}\/)[^\s]+/g, " […]")
    .replace(/(?:\b[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, "[…]")
    .replace(/[\w.+-]+@[^\s,;]+/gu, "[…]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[…]")
    .replace(/(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}(?:%[\w.-]+)?/gi, "[…]")
    .replace(/\b(?:\d[ -]?){9,}\b/g, "[…]")
    .replace(
      /\b[a-f0-9]{8}-[a-f0-9-]{27,}\b|(?=[\w+=/-]{32,})(?=[\w+=/-]{0,40}\d)[\w+=/-]{32,}/gi,
      "[…]",
    )
    .replace(/(?:^|\s)[a-z_]+["']?\s*[:=]\s*["'][^"']+["']/gi, " […]")
    .replace(
      /\b(?:user|owner|profile|name|uid|pid|guid|host|machine|computer|deviceid|realname|login)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^,;]+)/gi,
      "[…]",
    )
    .replace(/\b(?:private|secret)\w*/gi, "[…]")
    .replace(/\[([A-Z]+) Client \d+\]/g, "[$1 Client]")
    .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, "[…]")
    .trim();
  if (msg.includes("@")) return "";
  msg = msg.replace(/[가-힣]{2,4}\s+\[…\]/g, "[…]");
  return msg ? time + msg : "";
}
// A serialized spawn error can put short credentials on subsequent lines.
// Remove the block before interpreting either error signals or their context.
function withoutStarterArguments(text: string) {
  text = stripVTControlCharacters(text).replace(/\p{Cf}/gu, "");
  if (
    !kakaoArguments.test(text) &&
    !foldedHeader.test(text) &&
    !privateField.test(text) &&
    !privateCode.test(text)
  )
    return text;
  let argumentBlock = false;
  return text
    .split(/\r?\n/)
    .map((raw) => {
      if (
        kakaoArguments.test(raw) ||
        foldedHeader.test(raw) ||
        privateCode.test(raw) ||
        (privateField.test(raw) && /[:=：]\s*$/.test(raw))
      ) {
        argumentBlock = true;
        return "";
      }
      if (argumentBlock) {
        if (
          !stamp.test(raw) &&
          !/^\[(?:ERROR|WARN|INFO|DEBUG|CRIT)\b/.test(raw)
        )
          return "";
        argumentBlock = false;
      }
      return raw;
    })
    .join("\n");
}

// Keep evidence beside its summary before the optional, size-limited context.
function pinnedFindings(source: string, label: string, text: string) {
  const rows = findingRows(text);
  if (!rows.length) return [];
  return [
    "[" +
      source +
      " 단서 · " +
      label +
      "] " +
      rows.map((r) => r.label).join(" / "),
    ...rows.map(({ line, signal }) => {
      const local = logTimeKst(line);
      const time = local.match(stamp)?.[0].trim() ?? "";
      const safe = maskedLine(local);
      const detail =
        signal.startsWith("Failed to open LMDB") ||
        !safe ||
        safe.length > 142 ||
        !safe.toLowerCase().includes(signal.split(" · ").at(-1)!.toLowerCase())
          ? [time, signal].filter(Boolean).join(" ")
          : safe;
      return "! " + detail;
    }),
  ];
}
export function contextLog(text: string, limit: number, amd = false) {
  return diagnosticContext(withoutStarterArguments(text), limit, amd);
}
function diagnosticContext(text: string, limit: number, amd = false) {
  let setSleep = 0,
    followup = 0;
  let previous: { index: number; key: string } | undefined;
  let nv = 0,
    sleep = 0;
  let overlay = 0,
    pipeline = 0;
  const lines = text
    .split(/\r?\n/)
    .map((raw, index) => {
      if (LogParser.isClientChat(raw) || isConnectionDetail(raw)) return "";
      if (amd && raw.includes("[STREAMLINE]")) {
        const match = raw.match(
          /^(\d{4}[-/]\d\d[-/]\d\d[ T]\d\d:\d\d:\d\d)\s+\d+\s+\w+\s+\[CRIT Client (\d+)\]\s+\[STREAMLINE\].*?\[tid:(\d+)\]/i,
        );
        const key = match?.slice(1).join("/");
        if (
          /\bNvAPI_D3D_SetSleepMode\s*\(.*\)\s+failed error -6\s*$/i.test(raw)
        ) {
          previous = key ? { index, key } : undefined;
          setSleep++;
          return "";
        }
        if (
          previous &&
          index - previous.index <= 3 &&
          key === previous.key &&
          /\[slSetData\]\s+ctx\.compute->setSleepMode\(ctx\.constants\) failed 1 \(Error\)\s*$/i.test(
            raw,
          )
        ) {
          followup++;
          previous = undefined;
          return "";
        }
      }
      if (
        /Write-Error\s+\$_\.Exception\.Message|^\s*(?:\}\s*catch\s*\{|exit 1|\})\s*$/i.test(
          raw,
        )
      )
        return "";
      if (
        /gameoverlayrenderer\.so.*LD_PRELOAD.*wrong ELF class.*ignored/i.test(
          raw,
        )
      ) {
        overlay++;
        return "";
      }
      if (/failed to be recorded earlier.*Fossilize/i.test(raw)) {
        pipeline++;
        return "";
      }
      if (
        amd &&
        /\bNvAPI_D3D_GetLatency\s*\(.*\)\s+failed error -6\s*$/i.test(raw)
      ) {
        nv++;
        return "";
      }
      if (
        amd &&
        /\bNvAPI_D3D_GetSleepStatus\s*\(.*\)\s+failed error -6\s*$/i.test(raw)
      ) {
        sleep++;
        return "";
      }
      return maskedLine(logTimeKst(raw));
    });
  const notes = [
    setSleep
      ? "[호환 경고] AMD · NvAPI_D3D_SetSleepMode error -6 " +
        setSleep +
        "회" +
        (followup ? " (Streamline 후속 경고 " + followup + "회)" : "")
      : "",
    sleep
      ? "[호환 경고] AMD · NvAPI_D3D_GetSleepStatus error -6 " + sleep + "회"
      : "",
    nv ? "[호환 경고] AMD · NvAPI_D3D_GetLatency error -6 " + nv + "회" : "",
    overlay
      ? "[호환 경고] Steam 오버레이 ELF 불일치 · 무시됨 " + overlay + "회"
      : "",
    pipeline ? "[그래픽 경고] Fossilize 미기록 " + pipeline + "회" : "",
  ]
    .filter(Boolean)
    .join("\n");
  if (text && !lines.some(Boolean))
    return (notes || "표시할 진단 항목 없음").slice(0, limit);
  if (notes)
    return (
      notes +
      "\n" +
      renderContext(lines, limit - notes.length - 1)
    ).slice(0, limit);
  return renderContext(lines, limit);
}
function renderContext(lines: string[], limit: number) {
  const counts = new Map<string, number>();
  const keys = lines.map((line) => {
    if (!failure.test(line) && !line.includes("[인증] ")) return "";
    const key = line
      .replace(stamp, "")
      .replace(/^\d{1,12}\s+[\da-f]+\s+(?=\[[A-Z]+ Client\])/i, "");
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  let remaining = limit - 25;
  const output = new Map<number, string>();
  const used = new Set<string>();
  function add(i: number) {
    const value = lines[i],
      key = keys[i];
    if (!value || output.has(i) || (key && used.has(key))) return;
    const n = counts.get(key) ?? 0;
    const suffix = n > 1 ? " (" + n + "회)" : "";
    const cap = Math.min(key ? 340 : 145, remaining - 4 - suffix.length);
    const tail = Math.floor(cap * 0.43);
    if (cap < 32) return;
    const row =
      (key ? "! " : "  ") +
      (value.length > cap
        ? value.slice(0, cap - tail - 1) + "…" + value.slice(-tail)
        : value) +
      suffix;
    output.set(i, row);
    if (key) used.add(key);
    remaining -= row.length + 1;
  }
  for (let i = lines.length - 1; i >= 0 && remaining > 35; i--) {
    if (!keys[i] || used.has(keys[i])) continue;
    add(i);
    for (const j of [i - 1, i + 1, i - 2, i + 2]) add(j);
  }
  const notice = lines.find((x) => x.startsWith("안내: Wine/Proton"));
  if (!output.size) {
    const summary = trace(lines.join("\n"), limit);
    return notice ? (notice + "\n" + summary).slice(0, limit) : summary;
  }
  return (
    "[! 오류 후보 / 전후 2줄]\n" +
    [...output.keys()]
      .sort((a, b) => a - b)
      .map((i) => output.get(i))
      .join("\n")
  ).slice(0, limit);
}
type Entry = { content: string; isError: boolean; timestamp?: number };
type LauncherSummary = {
  errors: number;
  preparation: string;
  handoff?: string;
  hasPreparationDetail: boolean;
  priority: string[];
  text: string;
};
type History = {
  key: string;
  before?: WeakRef<Entry>;
  exit?: number;
  preparation?: LaunchPreparation;
  saved?: LauncherSummary;
};
// The existing 200-entry logger is a single rolling buffer. At handoff keep
// only the previous launch's masked excerpt, never raw entries or a window.
const histories = new Map<string, History>();
let activeHistory: History | undefined;
let launchRevision = 0;

function checkReportLaunch(activeAtStart: History | undefined) {
  if (activeHistory !== activeAtStart)
    throw new Error(
      "수집 중 게임 실행 요청이 변경됐습니다. 버그 제보를 다시 열어 주세요.",
    );
}

// An adjacent log entry can be a page title, a multi-line request object
// or a command. Keep only known events, never the free-form payload.
function launcherLine(entry: Entry) {
  const text = entry.content.slice(0, 4096);
  const time = entry.timestamp
    ? new Date(entry.timestamp).toISOString() + " "
    : "";
  if (entry.isError)
    return time + "[ERROR] " + (safeLaunchError(text) || "[…]");
  if (
    isConnectionDetail(text) ||
    /kakaogamesstarter|daumgamestarter|--kakao|"spawnargs"/i.test(text)
  )
    return "";
  const skipped = skipPowerShell.exec(text);
  if (skipped) return time + skipped[0];
  if (privateLine.test(text)) return "";
  if (failure.test(text)) {
    const reason = safeLaunchError(text);
    return reason ? time + "[WARN] " + reason : "";
  }
  const fields = (text.match(component) ?? []).filter(
    (part) => !/\.dll$/i.test(part) || knownFile.test(part),
  );
  return fields.length
    ? time + [...new Set(fields)].slice(0, 4).join(" · ")
    : "";
}

function historySummary(
  entries: Entry[],
  game: string,
  run?: History,
): LauncherSummary {
  if (run?.saved) return run.saved;
  const before = run?.before?.deref();
  const recent = before
    ? entries.slice(entries.lastIndexOf(before) + 1)
    : entries;
  // Both version checks run in the background. Their warnings are not
  // evidence of an authentication failure, even if the text says "failed".
  const checks = new Map<string, string>();
  const history = recent.filter((entry) => {
    if (entry.isError) return true;
    const check =
      /^\[(POE[12])\] (master socket|gh-pages fallback) failed\b/.exec(
        entry.content,
      );
    if (!check) return true;
    if (check[1] === game)
      checks.set(
        check[2] === "master socket" ? "패치 서버" : "보조 서버",
        entry.content,
      );
    return false;
  });
  const errors = history.filter((e) => e.isError);
  const priority: string[] = [];
  const prep = run?.preparation;
  const stage = prep?.summary();
  const preparation =
    prep && stage ? "[실행 준비] " + kst(prep.time) + " KST · " + stage : "";
  // Pin real logger errors separately from the small, keyword-based
  // surrounding excerpt. Do not split an Error's JSON into raw context rows.
  const byEntry = new Map<Entry, string>();
  const groups = new Map<
    string,
    {
      count: number;
      first?: number;
      last?: number;
      error: boolean;
      login: boolean;
    }
  >();
  for (const entry of history) {
    if (isConnectionDetail(entry.content.slice(0, 4096))) continue;
    const login = loginErrorExcerpt(entry.content);
    const reason = entry.isError ? safeLaunchError(entry.content) : login;
    if (!reason) continue;
    const group = groups.get(reason) ?? {
      count: 0,
      first: entry.timestamp,
      error: false,
      login: !!login,
    };
    group.count++;
    group.last = entry.timestamp;
    group.error ||= entry.isError;
    groups.delete(reason);
    groups.set(reason, group);
    byEntry.set(entry, reason);
  }
  const pinned = new Set<string>();
  const newest = [...groups]
    .reverse()
    .sort(([, a], [, b]) => Number(b.login) - Number(a.login));
  for (const [reason, group] of newest) {
    if (stage?.includes(reason)) {
      pinned.add(reason);
      continue;
    }
    if (priority.length >= 3) break;
    pinned.add(reason);
    const first =
      group.first && group.last && group.first !== group.last
        ? " · 최초 " + kst(group.first).slice(11)
        : "";
    priority.push(
      (group.error ? "[런처 오류] " : "[로그인 경고] ") +
        (group.last ? kst(group.last) + " KST · " : "") +
        reason +
        (group.count > 1 ? " (" + group.count + "회" + first + ")" : ""),
    );
  }
  if (errors.length && !pinned.size && !prep?.hasDetail)
    priority.push("[런처 오류] 안전하게 표시할 수 있는 상세 문구 없음");
  if (checks.size)
    priority.push(
      "[백그라운드 버전 조회 경고] " +
        [...checks]
          .map(
            ([source, detail]) =>
              source + " " + (safeLaunchError(detail) || "조회 실패"),
          )
          .join(" / "),
    );
  const selected = new Set<number>();
  for (const e of errors.slice(-20)) {
    const i = history.indexOf(e);
    for (let j = i - 2; j <= i + 2; j++) selected.add(j);
  }
  const lines = history
    .filter(
      (e, i) =>
        (i >= history.length - 120 || selected.has(i)) &&
        !pinned.has(byEntry.get(e) ?? "") &&
        !/\[KakaoDirectLaunch\].*(?:마지막 \d+줄|Game process exited)/.test(
          e.content,
        ),
    )
    .map(launcherLine);
  return {
    errors: errors.length,
    preparation,
    handoff: prep?.kakao?.summary(kst),
    hasPreparationDetail: prep?.hasDetail ?? false,
    priority,
    text: lines.some(Boolean) ? contextLog(lines.join("\n"), 365) : "",
  };
}

export function beginLauncherHistory(
  game: string,
  channel: string,
  preparation?: LaunchPreparation,
) {
  requestReportRun(game, channel);
  const key = game + "/" + channel;
  const previous = activeHistory;
  const next: History = { key, preparation };
  activeHistory = next;
  launchRevision++;
  histories.set(key, next);
  try {
    const entries = getLogHistory();
    const last = entries.at(-1);
    if (last) next.before = new WeakRef(last);
    if (previous && previous.key !== key) {
      previous.saved = historySummary(
        entries,
        previous.key.split("/")[0],
        previous,
      );
      previous.preparation = undefined;
      previous.before = undefined;
    }
  } catch {
    // Diagnostic failures must not prevent a game from launching.
    if (previous && previous.key !== key) histories.delete(previous.key);
  }
}

export function helperExitRecorder(game: string) {
  // Capture this attempt, since a helper can exit after a new game starts.
  const run = histories.get(game + "/Kakao");
  return (code: number | null) => {
    if (run && code !== null) run.exit = code;
  };
}

// Preserve complete lines at the deployed relay limit. Authentication and
// connection evidence go before optional excerpts and graphics warnings.
function fitReport(parts: string[]) {
  const text = parts.join("\n");
  if (text.length <= 4096) return text;
  const omitted = "\n… 일부 상세 로그 생략";
  const end = text.lastIndexOf("\n", 4096 - omitted.length);
  return text.slice(0, end < 0 ? 4096 - omitted.length : end) + omitted;
}

export async function collectReport(
  version: string,
  config: Record<string, unknown>,
  gameDir: string | null,
  history: Entry[],
  base?: string,
) {
  const game = config.activeGame === "POE1" ? "POE1" : "POE2";
  const channel = config.serviceChannel === "GGG" ? "GGG" : "Kakao";
  const activeAtStart = activeHistory;
  const selectedHistory = histories.get(game + "/" + channel);
  const launcher = historySummary(
    activeHistory && !selectedHistory ? [] : history,
    game,
    selectedHistory,
  );
  const mode =
    config.frameGenerationMode === "mako"
      ? "MAKO"
      : config.frameGenerationMode === "lsfg"
        ? "LSFG-VK"
        : "OFF";
  const empty = { text: "", label: "경로 미확인" };
  let gameLog: {
    text: string;
    label: string;
    loginStart?: () => Promise<string>;
  } = gameDir
    ? await readSession(
        path.join(
          gameDir,
          "logs",
          channel === "GGG" ? "Client.txt" : "KakaoClient.txt",
        ),
        game,
        channel,
      )
    : empty;
  if (gameDir && channel !== "GGG" && !gameLog.text && !gameLog.loginStart) {
    const fallback = await readSession(
      path.join(gameDir, "logs", "Client.txt"),
      game,
      channel,
    );
    // An empty shared Client.txt must not erase a Kakao log read or rotation failure.
    if (fallback.text || fallback.loginStart ||
        (gameLog.label.startsWith("이번 실행") && fallback.label.startsWith("로그 읽기 실패")))
      gameLog = fallback;
  }
  const fsrSelected =
    channel === "Kakao" && game === "POE2" && config.fsrLiteEnabled === true;
  const includeOpti =
    channel === "Kakao" && game === "POE2" &&
    (runFsrEnabled(gameDir, game, channel) ?? fsrSelected);
  const opt =
    gameDir && includeOpti
      ? await readSession(path.join(gameDir, "OptiScaler.log"), game, channel)
      : empty;
  const log = base?.startsWith("/")
    ? await reportScript(gameDir, game, channel)
    : empty;
  // Use the same filtered rows for the diagnostic summary and its evidence.
  // Connection records have their own allowlist for safe disconnect reasons.
  const gameText = withoutStarterArguments(gameLog.text);
  const scriptText = withoutStarterArguments(log.text);
  const optText = withoutStarterArguments(opt.text);
  const current = gameLog.label.startsWith("이번 실행");
  const { loginStart } = gameLog;
  let connection = connectionSummary(current ? gameLog.text : "", loginStart ? "tail" : "full");
  if (loginStart && !connection.length)
    connection = connectionSummary(await loginStart(), "head");
  const currentText = current ? gameText : "";
  const summary = clientSummary(gameDir, game, channel, currentText);
  const previous = lastFailures(game, channel, gameDir);
  const probe = await storageSummary(gameDir, game, channel, currentText).catch(
    () => "검사 불가",
  );
  const optStatus = opt.label.startsWith("이번 실행")
    ? optiEvidence(optText)
    : undefined;
  const details = await environment(gameDir, game, channel);
  const account =
    channel === "Kakao" && !selectedHistory ? accountSummary() : "";
  const report = fitReport([
    "Decky POE Launcher " + version,
    game + " / " + channel,
    "[진단 요약]",
    launcher.preparation || summary,
    (launcher.hasPreparationDetail && !launcher.errors
      ? "추가 런처 오류 기록 없음"
      : "런처 오류 " + launcher.errors + "건") +
      (includeOpti && !launcher.preparation
        ? " · " + (optStatus ?? "업스케일링 미확인")
        : ""),
    ...(channel === "Kakao" && launcher.handoff ? [launcher.handoff] : []),
    ...(account ? ["[최근 계정 확인 · 수집 기준] " + account] : []),
    ...connection,
    ...launcher.priority,
    ...makoEvidence(scriptText),
    ...(previous ? ["[이번 런처의 최근 실패]", previous] : []),
    ...pinnedFindings("게임", gameLog.label, gameText),
    ...pinnedFindings("실행 스크립트", log.label, scriptText),
    "[제보 시점 검사]",
    probe,
    "[실행 환경]",
    details,
    channel === "GGG"
      ? "GGG 직접 실행 · 카카오 그래픽 설정 미적용"
      : "현재 선택 " + mode + " / FSR " + (fsrSelected ? "ON" : "OFF"),
    "수집 시각 " + kst(Date.now()) + " KST",
    ...(launcher.text || selectedHistory?.exit !== undefined
      ? [(selectedHistory ? game + " 런처 기록" : "현재 런처") + " (KST)"]
      : []),
    ...(selectedHistory?.exit !== undefined
      ? [
          "최근 실행 도우미 종료 코드 " +
            selectedHistory.exit +
            " (게임 종료 코드와 별개)",
        ]
      : []),
    ...(launcher.text ? [launcher.text] : []),
    "실행 스크립트 · " + log.label,
    ...(log.text ? [diagnosticContext(scriptText, 340)] : []),
    "게임 (KST) · " + gameLog.label,
    ...(launcher.preparation && !gameLog.text
      ? []
      : [diagnosticContext(gameText, 1150, await amdOnly())]),
    ...(includeOpti && (!launcher.preparation || opt.text)
      ? ["OptiScaler · " + opt.label, diagnosticContext(optText, 320)]
      : []),
  ]);
  checkReportLaunch(activeAtStart);
  return report;
}
// A closed dialog can finish its storage checks after a newer preview opens.
// Keep only the masked text belonging to the latest request.
export class ReportPreview {
  constructor(private readonly selection: () => string = () => "") {}
  private selected?: string;
  private revision = 0;
  private launch?: number;
  private text?: string;

  clear() {
    this.revision++;
    this.text = undefined;
    this.selected = undefined;
  }

  async prepare(collect: () => Promise<string>) {
    this.clear();
    const selected = this.selection();
    const activeAtStart = activeHistory;
    const revision = this.revision;
    const text = await collect();
    checkReportLaunch(activeAtStart);
    if (revision === this.revision) {
      if (this.selection() !== selected)
        throw new Error("수집 중 선택한 게임이 변경됐습니다.");
      this.selected = selected;
      this.text = text;
      this.launch = launchRevision;
    }
    return text;
  }

  matches(value: unknown): value is string {
    if (this.selected === undefined) return false;
    if (this.selected !== this.selection()) {
      this.clear();
      return false;
    }
    return (
      this.launch === launchRevision &&
      typeof value === "string" && value.length <= 4096 && value === this.text
    );
  }
}

export function relayUrl(value: string) {
  return /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/report$/.test(value)
    ? value
    : "";
}
export async function deliver(
  url: string,
  report: string,
  consent: () => Promise<boolean>,
) {
  if (!relayUrl(url)) return "미설정";
  if (!(await consent())) return "취소";
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ report }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 429) return "잠시 후 다시 시도해 주세요.";
    if (
      response.ok &&
      ((await response.json()) as { ok?: boolean }).ok === true
    )
      return "전송 완료";
  } catch {
    // Leave the masked preview available for manual copying on failure.
  }
  return "전송을 확인하지 못했습니다. 보고서를 복사할 수 있습니다.";
}
