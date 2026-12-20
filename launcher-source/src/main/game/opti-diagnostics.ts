export type OptiMode = "normal" | "debug";
let pending: OptiMode = "normal";
export const pendingOpti = () => pending;
export function selectOpti(mode: unknown) {
  if (mode !== "normal" && mode !== "debug")
    throw new Error("Invalid OptiScaler mode");
  pending = mode;
  return pending;
}
export function makoEvidence(log: string) {
  const context = Array.from(
    log.matchAll(
      /^MAKO Renderer: mako-fg operation=context-open width=(\d{2,5}) height=(\d{2,5}) outputs=(\d+)\b/gm,
    ),
  ).at(-1);
  const result: string[] = [];
  if (context) {
    result.push(
      "MAKO FG 초기화 기록 " + context[1] + "×" + context[2] +
        " · 실제 생성 프레임 수 미확인",
    );
  }
  if (/^(?:MAKO Renderer: )?Game Swapchain Images compatibility active: policy=application-minimum\b/m.test(log)) {
    result.push("MAKO 스왑체인 호환 모드 활성화 기록 확인");
  }
  return result;
}

export function optiEvidence(log: string) {
  const active = log
    .match(
      /\b(?:active|current) (?:FSR4? )?(?:upscaler )?model\s*[:=]\s*(FSR4L-i8|FSR4-i8-2|FSR4-i8|FSR4-Upscale|FSR3|INT8 Lite)(?=\s|$)/gim,
    )
    ?.at(-1)
    ?.split(/[:=]/)
    .pop()
    ?.trim();
  const version = log
    .match(/FFX upscaler \[0\]: \d+\.\d+\.\d+/g)
    ?.at(-1)
    ?.split(": ")[1];
  const int8 = log
    .match(/\bFSR\.Fsr4ForceEnableInt8:[ \t]*\S+/g)
    ?.at(-1)
    ?.split(":")[1]
    ?.trim();
  const res = log
    .match(/Input Resolution: \d{2,5}x\d{2,5}/gi)
    ?.at(-1)
    ?.split(": ")[1];
  const result = log.match(/Upscaling done:\s*(true|false)/gi)?.at(-1);
  const state = result
    ? /true$/i.test(result)
      ? "최근 업스케일링 성공"
      : "최근 업스케일링 실패"
    : /Creating new fsr31 upscaler/i.test(log)
      ? "FSR 초기화 요청 확인 · 프레임 처리 미확인"
      : "업스케일링 미확인";
  return [
    state,
    int8 === "3" ? "INT8 설정값 3 확인" : "",
    "활성 모델 " + (active ?? "미확인"),
    version ? "FFX[0] " + version : "",
    res ? "입력 " + res : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
