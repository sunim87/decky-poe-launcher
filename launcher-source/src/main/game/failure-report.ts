import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { isConnectionDetail } from "./connection-summary";
import { probe } from "./patch-storage";
import { getGameStatus } from "../state/GameStatusStore";
import { LogParser } from "../utils/LogParser";

const names =
  /\b(?:D3D12Core\.dll|D3D12SDKLayers\.dll|dxgi\.dll|Content\.ggpk|PathOfExile(?:2)?(?:_x64)?(?:_KG)?\.exe|POE2?_Launcher\.exe|OptiScaler\.ini|amd_fidelityfx_(?:upscaler_|framegeneration_)?dx12\.dll)\b/i;
const denied =
  /\b(?:EPERM|EACCES)\b|access (?:is )?denied|permission denied|0x80070005/i;
// The client can report a stalled Present before logging in. This does not
// identify the responsible Vulkan layer or prove that the process crashed.
export const presentDeadlock =
  /\bDeadlock detected with timeout \d{1,8}ms;\s*running graph nodes:\s*Present\b/i;
const causes: [RegExp, string][] = [
  [presentDeadlock, "화면 출력 교착 (Present)"],
  [/게임 설정 파일이 변경되었습니다/, "게임 설정 파일 변경 충돌"],
  [/\[TEXTURE\]\s+Insufficient VRAM\b/i, "그래픽 메모리 부족 경고"],
  [
    /\b(?:ENOSPC|EDQUOT)\b|no space left|disk full|error 112\b/i,
    "저장 공간·할당량 부족",
  ],
  [/\bEROFS\b|read.only file system/i, "읽기 전용"],
  [
    /\b(?:EBUSY|ETXTBSY)\b|sharing violation|error 32\b|0x80070020/i,
    "파일 사용 중·공유 위반",
  ],
  [denied, "접근 거부"],
  [/\bEIO\b|input.output error/i, "저장장치 입출력 오류"],
  [/\bENOENT\b|no such file/i, "파일·경로 없음"],
  [
    /failed writing received data|failure writing output to destination/i,
    "패치 쓰기 실패 (원인 미확인)",
  ],
  [/checksum mismatch|hash mismatch|검증 실패/i, "무결성 검사 실패"],
  [
    /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|EAI_AGAIN|ERR_NETWORK|ERR_STREAM_PREMATURE_CLOSE)\b|network error/i,
    "네트워크·시간 초과",
  ],
  [/EXCEPTION_ACCESS_VIOLATION|0xc0000005/i, "메모리 접근 위반"],
  [/out of video memory|VK_ERROR_OUT_OF_DEVICE_MEMORY/i, "그래픽 메모리 부족"],
  [
    /out of memory|bad_alloc|E_OUTOFMEMORY|VK_ERROR_OUT_OF_HOST_MEMORY/i,
    "메모리 부족",
  ],
  [
    /DXGI_ERROR_DEVICE_(?:HUNG|REMOVED|RESET)|VK_ERROR_DEVICE_LOST|device lost/i,
    "그래픽 장치 응답 중단",
  ],
  [
    /unhandled (?:exception|page fault)|fatal exception|SIGSEGV|SIGABRT|segmentation fault|crash dump (?:written|saved)/i,
    "예외·충돌 기록",
  ],
  [/0xc0000135|STATUS_DLL_NOT_FOUND/i, "필수 DLL 없음"],
];
function describe(text: string) {
  const cause = causes.find(([re]) => re.test(text))?.[1];
  const file = text.match(names)?.[0];
  const code = text.match(
    /\b(?:ENOSPC|EDQUOT|EIO|EBUSY|EROFS|EACCES|EPERM|ENOENT|ETIMEDOUT|ECONNRESET|ERR_STREAM_PREMATURE_CLOSE|0xc0000005|0xc0000135|DXGI_ERROR_DEVICE_(?:HUNG|REMOVED|RESET)|VK_ERROR_DEVICE_LOST)\b/i,
  )?.[0];
  return [file, cause, code].filter(Boolean).join(" · ");
}
type Stage =
  | "설치 임시 폴더"
  | "설치 다운로드"
  | "설치 파일 저장"
  | "설치 파일 검증"
  | "설치 파일 실행"
  | "패치 다운로드"
  | "패치 백업"
  | "패치 교체"
  | "패치 임시 폴더"
  | "게임 파일 확인"
  | "실행 전 저장소"
  | "그래픽 설정"
  | "게임 시작"
  | "실행 경로";
const records = new Map<string, string>();
export function scope(game: string, service: string) {
  return game + "/" + (service === "GGG" ? "GGG" : "Kakao");
}
export function failed(stage: Stage, error: unknown, target = "", file = "") {
  const e = error as NodeJS.ErrnoException & {
    dest?: string;
    response?: { status?: number };
  };
  const http = e?.response?.status;
  const text = [file, e?.code, e?.message, e?.path, e?.dest].join(" ");
  const where = text.includes("[TEMP]")
    ? "임시 폴더"
    : text.includes("[GAME]")
      ? "게임 폴더"
      : "";
  const detail = [
    where,
    e?.code === "SETUP_INCOMPLETE"
      ? "설치 파일 다운로드 미완료"
      : e?.code === "SETUP_EXIT"
        ? `설치 프로그램 종료 코드 ${Number.isInteger(e.errno) ? e.errno : "미확인"} · 게임 파일 미확인`
      : e?.code === "INVALID_WINDOWS_BINARY"
        ? "실행 파일 형식·크기 오류"
        : describe(text),
    Number.isInteger(http) ? "HTTP " + Number(http) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const stamp = new Date(Date.now() + 32400000)
    .toISOString()
    .slice(5, 19)
    .replace("T", " ");
  records.set(
    target,
    stamp + " KST " + stage + " 실패 · " + (detail || "원인 미확인"),
  );
  if (records.size > 24) records.delete(records.keys().next().value!);
}
export function lastFailures(
  game: string,
  channel: string,
  dir: string | null,
) {
  return [records.get(scope(game, channel)), dir ? records.get(dir) : undefined]
    .filter(Boolean)
    .join("\n");
}
export function findingRows(log: string) {
  const rows = new Map<
    string,
    { label: string; line: string; signal: string; priority: number }
  >();
  const lines = log.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].slice(0, 4096);
    if (isConnectionDetail(line)) continue;
    if (
      LogParser.isClientChat(line) ||
      /LD_PRELOAD.*ignored|Fossilize WARN|@(?:From|To)|\b(?:chat|whisper|guild|party)\b/i.test(
        line,
      )
    )
      continue;
    const match = causes.find(([pattern]) => pattern.test(line));
    if (!match) continue;
    const cache = line.match(
      /Failed to open LMDB environment at .*?[\\/](Pipelines|Shaders)(?:\.tmp)?(?=[.'"\s]|$)/i,
    );
    const file = line.match(names)?.[0];
    const patch =
      /\bpatch(?:er|ing)?\b|\[PatchManager\]|패치|failed writing received data|failure writing output to destination/i.test(
        line,
      );
    const access = denied.test(line);
    let label = describe(line);
    let signal = [file, line.match(match[0])?.[0]].filter(Boolean).join(" · ");
    if (cache) {
      label = "그래픽 캐시 " + match[1] + " (" + cache[1] + " · LMDB)";
      signal =
        "Failed to open LMDB environment at […]/" +
        cache[1] +
        ". Error: " +
        line.match(match[0])![0];
    } else if (access && match[0] === denied) {
      label =
        (patch ? "패치 권한" : file ? "게임 파일 권한" : "대상 미확인") +
        " · " +
        label;
    }
    if (!rows.has(label))
      rows.set(label, {
        label,
        line,
        signal,
        priority: match[0] === presentDeadlock
          ? 4
          : cache
            ? 1
            : patch || (file && access) || match[1] === "저장 공간·할당량 부족"
              ? 3
              : match[1] === "파일·경로 없음"
                ? 0
                : 2,
      });
  }
  return [...rows.values()].sort((a, b) => b.priority - a.priority).slice(0, 3);
}
export function logFindings(log: string) {
  return findingRows(log)
    .map((r) => r.label)
    .join(" / ");
}
async function writeStatus(dir: string) {
  try {
    const free = await probe(dir);
    return (
      "쓰기 가능" +
      (free === null ? "" : " " + (free / 1024).toFixed(1) + "GiB")
    );
  } catch (error) {
    return describe(String(error)) || "쓰기 검사 실패";
  }
}
async function access(dir: string, parts: string[]) {
  const file = path.join(dir, ...parts);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return "검사 생략";
    const handle = await fs.open(file, "r+");
    await handle.close();
    return stat.size ? "열기 가능" : "0바이트";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "없음" : describe(code ?? "") || "열기 실패";
  }
}
export async function cacheCheck(
  game: string,
  log: string,
  root = process.env.LOCALAPPDATA,
) {
  const rows: string[] = [];
  for (const name of ["Shaders", "Pipelines"]) {
    if (
      !log
        .split("\n")
        .some(
          (line) =>
            /Failed to open LMDB environment at/i.test(line) &&
            !LogParser.isClientChat(line) &&
            !isConnectionDetail(line) &&
            line
              .replaceAll("\\", "/")
              .includes("/" + name + ". Error: Access denied"),
        )
    )
      continue;
    if (!root || !path.isAbsolute(root)) return "\nLMDB 기본 경로 미확인";
    const dir = path.join(
      root,
      game === "POE1" ? "Path of Exile" : "Path of Exile 2",
      name,
    );
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) {
      rows.push(name + " 기본 폴더 미확인");
      continue;
    }
    const data = await fs.lstat(path.join(dir, "data.mdb")).catch(() => null);
    rows.push(
      name +
        " " +
        (await writeStatus(dir)) +
        " · data.mdb " +
        (await access(dir, ["data.mdb"])) +
        (data?.isFile() ? " (" + Math.ceil(data.size / 1024) + "KiB)" : "") +
        " · lock.mdb " +
        (await access(dir, ["lock.mdb"])),
    );
  }
  return rows.length
    ? "\nLMDB 기본 경로 (실행 중 잠금·매핑 미검증)\n" + rows.join("\n")
    : "";
}
export async function storageSummary(
  dir: string | null,
  game: string,
  channel: string,
  current = "",
) {
  const status = getGameStatus(
    game,
    channel === "GGG" ? "GGG" : "Kakao Games",
  ).status;
  if (status !== "idle") return "실행·설치 상태 확인 중 · 쓰기 검사 생략";
  const temp = await writeStatus(tmpdir());
  if (!dir || !path.isAbsolute(dir)) return "게임 경로 미확인 · 임시 " + temp;
  const known = await Promise.all(
    [
      "PathOfExile_KG.exe",
      "PathOfExile.exe",
      "PathOfExile_x64.exe",
      "Content.ggpk",
    ].map((name) =>
      fs
        .stat(path.join(dir, name))
        .then((s) => s.isFile())
        .catch(() => false),
    ),
  );
  if (!known.some(Boolean))
    return "게임 파일 미확인 · 게임 쓰기 검사 생략 · 임시 " + temp;
  const gameStatus = await writeStatus(dir);
  const files = [["Content.ggpk"], ["D3D12", "D3D12Core.dll"], ["dxgi.dll"]];
  const values = await Promise.all(files.map((parts) => access(dir, parts)));
  return (
    "게임 " +
    gameStatus +
    " · 임시 " +
    temp +
    "\n" +
    files
      .map((p, i) => p.at(-1) + (i === 2 ? "(선택)" : "") + " " + values[i])
      .join(" / ") +
    (await cacheCheck(game, current))
  );
}
