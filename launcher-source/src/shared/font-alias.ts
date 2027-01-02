export const FONT_ALIAS_LIMIT = 100;

/** Names appear in lists, so keep them on one visible line. */
export function cleanFontAlias(value: unknown) {
  const alias = typeof value === "string" ? value.trim() : "";
  if (!alias || /^[\p{Cf}\s]*$/u.test(alias)) throw new Error("폰트 이름을 입력해 주세요.");
  if (alias.length > FONT_ALIAS_LIMIT)
    throw new Error(`폰트 이름은 ${FONT_ALIAS_LIMIT}자 이내로 입력해 주세요.`);
  if (/\p{Cc}/u.test(alias)) throw new Error("폰트 이름에 사용할 수 없는 문자가 있습니다.");
  return alias;
}
