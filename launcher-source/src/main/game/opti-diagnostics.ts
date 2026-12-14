export type OptiMode = "normal" | "debug";
let pending: OptiMode = "normal";
export const pendingOpti = () => pending;
export function selectOpti(mode: unknown) {
  if (mode !== "normal" && mode !== "debug")
    throw new Error("Invalid OptiScaler mode");
  pending = mode;
  return pending;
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
  const version = log.match(/FFX upscaler \[0\]: (\d+\.\d+\.\d+)/)?.[1];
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
    "활성 모델 " + (active ?? "미확인"),
    version ? "FFX[0] " + version : "",
    res ? "입력 " + res : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
