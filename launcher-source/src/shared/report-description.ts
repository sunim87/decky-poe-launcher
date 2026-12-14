export function cleanDescription(text: string) {
  return text
    .replace(/[\u0000-\u0009\u000b-\u000c\u000e-\u001f\u007f]/g, " ")
    .slice(0, 1000)
    .split(/\r?\n/)
    .map((line) =>
      /:\/\/|@|(?:bearer|webhook|passwd|api[_-]?key|token|cookie|authorization|password|secret|--kakao|usercode|sessionid|session|비밀번호|암호)|비밀번호|암호|(?:\d[ -]?){9,}|(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[A-Za-z]:[\\/]|\/(?:home|run|var)\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z0-9_-]{28,}/i.test(
        line,
      )
        ? "[민감 정보가 포함될 수 있는 줄 제외]"
        : line,
    )
    .join("\n")
    .slice(0, 1000);
}
