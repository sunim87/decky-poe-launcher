import { appendFileSync } from "node:fs";
import path from "node:path";

import { LoggerBase, LoggerOptions } from "../../shared/logger-base";
import { AppContext, DebugLogEvent, EventType } from "../events/types";

let globalContext: AppContext | null = null;
let logEmitter: ((event: DebugLogEvent) => void) | null = null;

// 초기 로그 소실 방지를 위한 버퍼
const MAX_LOG_HISTORY = 200;
const MAX_ENTRY_CHARS = 16384;
const MAX_HISTORY_CHARS = 256 * 1024;
let historyChars = 0;

// Copy truncated strings: a V8 substring can keep the entire source alive.
function boundedLog(content: string) {
  if (content.length <= MAX_ENTRY_CHARS) return content;
  const excerpt = content.slice(0, 12287) + "…" + content.slice(-4096);
  return Buffer.from(excerpt, "utf16le").toString("utf16le");
}
const logHistory: DebugLogEvent["payload"][] = [];

export function recordAutomationStep(content: string): void {
  const base = process.env.POE_LAUNCHER_BASE;
  if (process.env.POE_AUTOMATION_DIAGNOSTIC !== "1" || !base?.startsWith("/")) return;
  const step =
    /^\[Game Window\] Matched Handler: (\w{1,80})$/.exec(content)?.[0] ??
    /^\[Automation\] Timer updated: -?\d+ms \(Caller: \d+\)$/.exec(content)?.[0] ??
    [
      "[Automation] Process timed out",
      "[Poe2MainHandler] Clicked POE2 Main Start Button",
      "[KakaoDirectLaunch] Intercepted starter protocol",
      "[KakaoDirectLaunch] Ignoring duplicate starter protocol",
      "[KakaoDirectLaunch] Failed to spawn game",
      "[KakaoDirectLaunch] Game process exited",
      "[FrameGeneration] Game launch preparation failed",
      "[StartPoe2KakaoHandler] URL Loaded",
    ].find((prefix) => content.startsWith(prefix));
  if (!step) return;
  try {
    const directory = `Z:${base.replace(/\//g, "\\")}`;
    appendFileSync(path.join(directory, "automation-steps.log"),
      `${new Date().toISOString()} ${step}\n`);
  } catch {
    // Diagnostics must never interrupt the launcher.
  }
}

/**
 * 전역 로그 히스토리를 반환합니다.
 */
export function getLogHistory() {
  return [...logHistory];
}

/**
 * 앱 시작 시 ASCII 배너를 출력합니다.
 */
export function printBanner() {
  const banner = `
***************************************************************************************
 _   _  _____ ______ ______  _   _  _____   ___  ______          _       ___  ______ 
| \\ | ||  ___|| ___ \\|  _  \\| | | ||  ___| / _ \\ |  _  \\        | |     / _ \\ | ___ \\
|  \\| || |__  | |_/ /| | | || |_| || |__  / /_\\ \\| | | | ______ | |    / /_\\ \\| |_/ /
| . \` ||  __| |    / | | | ||  _  ||  __| |  _  || | | ||______|| |    |  _  || ___ \\
| |\\  || |___ | |\\ \\ | |/ / | | | || |___ | | | || |/ /         | |____| | | || |_/ /
\\_| \\_/\\____/ \\_| \\_||___/  \\_| |_/\\____/ \\_| |_/|___/          \\_____/\\_| |_/\\____/ 
***************************************************************************************
  `;
  banner.split("\n").forEach((line) => {
    if (line.trim()) {
      logger.log(line);
    }
  });
}

/**
 * 메인 프로세스에서 Logger가 AppContext와 로그 전송 콜백을 참조할 수 있도록 설정합니다.
 */
export function setupMainLogger(
  context: AppContext,
  emitter?: (event: DebugLogEvent) => void,
) {
  globalContext = context;
  if (emitter) {
    logEmitter = emitter;
  }
}

export class Logger extends LoggerBase {
  constructor(optionsOrType?: LoggerOptions | string) {
    const options =
      typeof optionsOrType === "string"
        ? { type: optionsOrType }
        : optionsOrType;
    super(options);
  }

  protected emit(content: string, isError: boolean, textColor?: string): void {
    recordAutomationStep(content);
    const payload: DebugLogEvent["payload"] = {
      type: this.type,
      content: content,
      isError: isError,
      timestamp: Date.now(),
      typeColor: this.typeColor,
      textColor: textColor || (isError ? "#FF5555" : this.textColor),
      priority: this.priority,
    };

    // 히스토리 버퍼에 추가 (최신 N개 유지)
    const entry = { ...payload, content: boundedLog(content) };
    logHistory.push(entry);
    historyChars += entry.content.length;
    while (logHistory.length > MAX_LOG_HISTORY || historyChars > MAX_HISTORY_CHARS) {
      historyChars -= logHistory.shift()!.content.length;
    }

    if (!globalContext || !logEmitter) return;

    logEmitter({
      type: EventType.DEBUG_LOG,
      payload,
    });
  }
}

// Default instance for general usage
export const logger = new Logger({ type: "GENERAL", priority: 0 });
