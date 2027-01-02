// Includes escaped starter URLs and the protocol payload without its scheme.
export const kakaoArguments =
  /kakaogamesstarter|daumgamestarter|--kakao\b|spawnargs\b|\.exe(?:\||%7c)[^\r\n]*(?:\||%7c)/i;

const hidden = "[…]";
// Proton helpers sometimes print a bare, dotted credential next to an error.
// Mask the whole word before other rules split it into individually short fields.
export function maskCompactCredentials(text: string) {
  return text.replace(/\S+/g, (word) =>
    /(?:^|[^\w-])(?:eyJ[\w-]{5,}\.{1,2}[\w-]+\.|[\w-]{12,}\.{1,2}[\w-]{8,}\.[\w-]{12,})/.test(word)
      ? hidden : word,
  );
}
const blocked = "[민감 정보가 포함될 수 있는 줄 제외]";
export const descriptionInputLimit = 2000;
export const descriptionReportLimit = 1000;

// Redact the whole field (including its label), so running this again in
// the main process produces exactly the same text as the renderer preview.
const field =
  /["']?(?:[\w-]{0,48}(?:token|secret|api[_ -]?key|session(?:[_ -]?id)?|user[_ -]?(?:code|id|name)?|account(?:[_ -]?(?:id|name))?|(?:steam|kakao|login)[_ -]?id|email|nickname|uid)|\bid|토큰|사용자\s*(?:코드|명|아이디|id)|인증\s*(?:번호|코드|정보)|계정(?:\s*(?:아이디|id))?|(?:카카오|스팀)\s*id|아이디|닉네임|캐릭터명|이름|성명|실명|이메일|전화번호|연락처)(?:은|는|이|가)?["']?\s*[:=：]\s*/gi;

// A short one-time code can look like an HTTP or socket error number.
// Only classify it by an explicit authentication label.
const codeLabel =
  /\[?(?:\b(?:[mht]?otp|pin|2fa|mfa)\]?(?:[_ -]?(?:code|번호|코드))?|\b(?:auth|verification|security|one[_ -]?time)[_ -]?code|(?:인증|보안|일회용)\s*(?:번호|코드))(?:은|는|이|가|을|를)?[\]"']?(?:\s*[:=：]\s*|\s+|(?=[\d０-９])|$)(?:is\s+)?(?:(?:(?:입력|값)\s*[:=：]?\s*)?[[(“"'【]?((?:[\d０-９][ -]?){2,11}[\d０-９](?![a-z\d０-９-]))[\])”"'】]?)?/gi;

// A field may contain spaces. Only keep the suffix after a clear delimiter,
// a closing quote or an identifiable diagnostic that follows the value.
const value =
  /^(?:"[^"]*"|'[^']*'|[^\s,;'"{}[\]]+)(?=$|[,;]\s|\s+(?:오류|로그인|접속|연결|인증|실패|만료|서버|게임|실행|HTTP\b|[45]\d\d\b|\((?:invalid|error|오류)\b|ERR[\w_]*\b|failed\b|login\b|connection\b|invalid\b))/i;
const sensitive =
  /:\/\/|@|bearer|webhook|passwd|api[_-]?key|token|cookie|authorization|password|secret|user[_ -]?(?:code|id)|session|비밀번호|암호|토큰|사용자\s*코드/i;

// A status message with no value is useful evidence in a login report.
const statusPhrase =
  /(?:\b(?:invalid|expired) (?:login |session )?token|\b(?:token|session) (?:has )?(?:expired|timed out|is invalid)|토큰(?:이)? (?:만료(?:되었습니다)?|누락|유효하지 않습니다))(?=\s*(?:$|[.,;!·)]))/gi;

function maskLine(line: string): string | undefined {
  // Keep raw headers, passwords, chat and folded credentials out entirely.
  if (
    /authorization|bearer|cookie|passwd|password|\bpwd\b|비밀번호|비번|패스워드|암호|(?:^|\s)@(?:From|To)\b/i.test(
      line,
    )
  )
    return;
  // Strip the whole URL first. Query fields often have their own delimiters.
  line = line.replace(
    /\b[a-z][\w+.-]{1,15}(?::\/\/|%3a%2f%2f)\S*/gi,
    hidden,
  );
  // Users also paste labels with a space or Korean particle instead of ":".
  // Anchor to an explicit identity label and keep ordinary status messages.
  line = line.replace(
    /(^|[\s(,])((?:카카오|스팀|로그인)\s*(?:계정|아이디|ID)|계정|아이디|닉네임|캐릭터명|사용자명|이메일|전화번호|연락처|이름|성명|실명|username|nickname|account(?: id)?|steam[_ -]?id|kakao[_ -]?id|user[_ -]?id|email)(?:은|는|이|가)?\s+(?![=:：]|로그인|연결|오류|인증|실패|잠금|확인|선택|변경|접속|정보|차단|만료|없음|(?:has|is|was|failed|login|locked|banned)\b)(?=\S)/gi,
    "$1account=",
  );
  line = line.replace(codeLabel, (label, digits, index, source) => {
    if (digits) return hidden;
    if (
      !/[:=：]/.test(label) &&
      /^(?:\[…\]|입력|확인|요청|오류|실패|만료|인증|로그인|HTTP\b|failed\b|error\b|expired\b|invalid\b|timed out\b|timeout\b)/i.test(
        source.slice(index + label.length),
      )
    )
      return label;
    return "account=";
  });
  let safe = "";
  let from = 0;
  for (const match of line.matchAll(field)) {
    if (match.index < from) continue;
    const start = match.index + match[0].length;
    const item = value.exec(line.slice(start));
    // Empty, unterminated or nested fields may continue onto the next line.
    if (!item) return;
    safe += line.slice(from, match.index) + hidden;
    from = start + item[0].length;
  }
  safe += line.slice(from);
  safe = maskCompactCredentials(safe)
    .replace(
      /(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|run|var|tmp|mnt|media|users|opt|usr|root|storage)\/).*?(?:\.(?:exe|dll|ggpk|ini|so|js|txt|log)\b(?=[\s),:]|$)|(?=['"](?:[\s,)]|$)|$))/gi,
      hidden,
    )
    // Hide an entire opaque blob before the phone/IP rules can split it.
    .replace(/\S+/g, (part) => (/[a-z0-9_-]{28,}/i.test(part) ? hidden : part))
    .replace(/[^\s,;()<>]+@[^\s,;()<>]+/gu, hidden)
    .replace(/\[[\da-f]*:[\da-f:.]+(?:%[\w.-]+)?\](?::\d+)?/gi, hidden)
    .replace(/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?/g, hidden)
    .replace(
      /(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}(?:%[\w.-]+)?|(?<!\w)[\da-f]{0,4}::[\da-f]{0,4}(?!\w)/gi,
      hidden,
    )
    .replace(/(?:\b[\da-f]{2}-){5}[\da-f]{2}\b/gi, hidden)
    .replace(
      /\b\d{4}-\d\d-\d\d(?= \d\d:\d\d)|\+?(?:[\d０-９][ .()-]{0,3}){8,}[\d０-９]/g,
      (number) => (/^\d{4}-\d\d-\d\d$/.test(number) ? number : hidden),
    );
  return sensitive.test(safe.replace(statusPhrase, "")) ? blocked : safe;
}

/** Mask logs before they leave the launcher through the clipboard or a file.
 * Each line stands alone, so one private line does not hide the rest. */
export function maskSharedText(text: string) {
  return text
    .split(/\r\n?|\n|\u2028|\u2029/)
    .map((line) => {
      const plain = line
        .slice(0, 8192)
        .replace(/\t/g, " ")
        .replace(/[\p{Cc}\p{Cf}]/gu, "");
      if (kakaoArguments.test(plain)) return "[카카오 실행 정보 제외]";
      return maskLine(plain) ?? blocked;
    })
    .join("\n");
}

function redactDescription(text: string) {
  // Look beyond the display limit so we don't reveal the beginning of an
  // email or field cut off at character 1000 in pasted input.
  const excerpt = text
    .slice(0, descriptionInputLimit)
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(/\t/g, " ")
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "");
  const lines: string[] = [];
  for (const line of excerpt.split("\n")) {
    if (kakaoArguments.test(line)) {
      lines.push("[카카오 실행 정보 제외]");
      break;
    }
    const safe = maskLine(line);
    if (safe === undefined) {
      lines.push(blocked);
      break;
    }
    lines.push(safe);
  }
  const masked = lines.join("\n");
  // At the raw input boundary, the browser may have cut an address before
  // its @. Prior redactions can move that partial word into the preview.
  if (
    text.length >= descriptionInputLimit &&
    masked.length <= descriptionReportLimit
  )
    return masked
      .replace(/[^\s…\]<>]+$/, hidden)
      .slice(0, descriptionReportLimit);
  return masked;
}

export function cleanDescription(text: string) {
  const masked = redactDescription(text);
  // The cutoff can itself create a field with a missing value. The consent
  // preview must account for the main process's second pass over that text.
  return masked.length > descriptionReportLimit
    ? redactDescription(masked.slice(0, descriptionReportLimit)).slice(
        0,
        descriptionReportLimit,
      )
    : masked;
}
