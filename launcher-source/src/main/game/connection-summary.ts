// A disconnect may also be next to an unrelated error, or look like a
// storage failure. Keep its raw text out of *all* other report sections.
export function isConnectionDetail(line: string) {
  return /\bAbnormal\s+disconnect\s*:|\b(?:Connected|Connecting) to (?:instance server at |(?:[\w-]+\.)*login\.pathofexile2?\.com\b)/i.test(line);
}

// Keep literal game messages, never free-form names, addresses, URLs, or
// authentication parameters. Unknown text is masked even without a label.
const phrases = [
  /(?:an )?unexpected disconnection(?: (?:has )?occurred)?/i,
  /(?:failed|unable) to connect to (?:the )?(?:(?:login|instance|authentication|game|patching) server|instance|server|realm)/i,
  /(?:the |your )?(?:connection to (?:the )?(?:login |instance |game )?server|connection to the realm) (?:was lost|has been lost|has been closed|timed out)/i,
  /(?:you have been |you were )?disconnected due to (?:inactivity|a timeout|a network error)/i,
  /(?:your )?login session has timed out/i,
  /(?:this |the )?operation requires (?:the account|you) to be logged in/i,
  /(?:an )?existing connection was forcibly closed by the remote host/i,
  /(?:you are |you were |you have been )?(?:not logged in|already logged in|logged in from another location)/i,
  /(?:the |your )?(?:connection|operation|request|login|authentication)(?: to (?:the )?server)? (?:has )?(?:timed out|failed|expired|was lost|was closed|was reset|was refused)/i,
  /(?:your )?authentication for instance transfer was invalid/i,
  /(?:invalid|expired) (?:login |authentication |session )?(?:token|ticket|credentials|session|key)/i,
  /(?:your |the )?(?:login |authentication )?(?:session|token|ticket) (?:has expired|expired|is invalid|is no longer valid)/i,
  /(?:the )?game server lost contact with (?:the )?realm/i,
  /(?:the )?(?:realm|server) is (?:currently )?(?:down|offline|full|unavailable|under maintenance)/i,
  /(?:you have been |you were )?(?:disconnected from (?:the )?server|kicked for performing too many actions too fast|logged out because you logged in from another location)/i,
  /(?:this |the )?operation cannot be performed because this instance is not the owner of the account/i,
  /(?:this |your )?account (?:has been locked|is already logged in|is locked|has been banned)/i,
  /(?:connection (?:reset by peer|refused|lost|timeout)|network error|access denied|ECONNRESET|ETIMEDOUT|ECONNABORTED)/i,
  /(?:서버(?:와의|에 대한)? )?(?:접속|연결)이 (?:예기치 (?:못하게|않게) )?(?:해제되었|해제됐|끊어졌|종료되었|종료됐)습니다/,
  /예기치 (?:못한|않은) (?:접속 해제|연결 끊김|오류)가 발생했습니다/,
  /(?:(?:로그인|인스턴스|게임) )?(?:서버|인스턴스)(?:에|와의)? (?:연결|접속)(?:할 수 없습니다|에 실패했습니다|하지 못했습니다)/,
  /(?:(?:로그인|접속|인증) )?(?:로그인|세션|인증|접속|연결|작업|요청|시간|토큰)(?: 시간이|이|에)? (?:만료되었습니다|초과되었습니다|실패했습니다|유효하지 않습니다)/,
  /(?:다른 위치에서 로그인하여|너무 많은 작업을 빠르게 수행하여) 접속이 해제되었습니다/,
];
const safePhrase = new RegExp(
  "^(?:" + phrases.map((p) => p.source).join("|") + ")(?=[\\s.!,:;(]|$)",
  "i",
);

function disconnectReason(raw: string) {
  const reason = raw.slice(0, 512).trim();
  if (!reason) return "로그에 사유 없음";
  // Only read a bounded prefix. A recognized error may be followed by
  // private diagnostics, which we never copy into the report.
  const message = reason.replace(/[ \t]+/g, " ");
  const first = safePhrase.exec(message)?.[0];
  if (!first) return "[…] (미인식 사유)";
  let length = first.length;
  // A second, more specific message can follow a generic login error.
  const separator = /^(?:[.!:] | - )/.exec(message.slice(length))?.[0];
  if (separator) {
    const next = safePhrase.exec(message.slice(length + separator.length))?.[0];
    if (next && length + separator.length + next.length <= 144)
      length += separator.length + next.length;
  }
  if (/^[.!](?= |$)/.test(message.slice(length))) length++;
  const more = raw.length > 512 || message.length > length;
  return message.slice(0, length) + (more ? " […]" : "");
}

// Called only on report preview, over the bounded log for this launch.
export function connectionSummary(text: string): string[] {
  let loginAt: number | undefined;
  let loginMs: number | undefined;
  let instanceMs: number | undefined;
  let details = false;
  let count = 0;
  let last = "";
  let recovered = false;
  let pid = "";
  let attempts = 0;
  const reasons: { text: string; time: string; count: number }[] = [];
  const event =
    /^\d{4}\/\d\d\/\d\d (\d\d:\d\d:\d\d) (\d{1,12}) [\da-f]+ \[(?:INFO|DEBUG|WARN|ERROR|CRIT) Client (\d+)\][ \t]+(.+)$/gim;
  for (const [, time, tick, client, msg] of text.matchAll(event)) {
    const login =
      /^Connected to (?:[\w-]+\.)*login\.pathofexile2?\.com in (\d{1,7})ms\.?$/i.exec(
        msg,
      );
    if (login) {
      pid = client;
      attempts++;
      loginAt = Number(tick);
      loginMs = Number(login[1]);
      details = false;
      instanceMs = undefined;
      recovered = false;
      continue;
    }
    if (pid && client !== pid) continue;
    if (/^Got Instance Details from login server/i.test(msg)) {
      pid = client;
      details = true;
      instanceMs = undefined;
      continue;
    }
    const instance = /^Connect time to instance server was (\d{1,7})ms/i.exec(msg);
    if (instance) {
      pid = client;
      instanceMs = Number(instance[1]);
      recovered = count > 0;
      continue;
    }
    const drop = /^Abnormal[ \t]+disconnect[ \t]*:/i.exec(msg);
    if (!drop) continue;
    pid = client;
    count++;
    const reason = disconnectReason(msg.slice(drop[0].length));
    if (reasons[0]?.text === reason) {
      reasons[0].count++;
      reasons[0].time = time;
    } else {
      reasons.unshift({ text: reason, time, count: 1 });
      if (reasons.length > 3) reasons.pop();
    }
    const delta = loginAt === undefined ? -1 : Number(tick) - loginAt;
    const phase =
      instanceMs !== undefined
        ? "인스턴스 연결 후"
        : details
          ? "인스턴스 정보 수신 후"
          : loginAt !== undefined
            ? "로그인 서버 연결 후"
            : "단계 미확인";
    last =
      time +
      " · " +
      phase +
      (delta >= 0 ? " · 로그인 서버 연결부터 " + delta + "ms" : "");
    recovered = false;
    loginAt = undefined;
    details = false;
    instanceMs = undefined;
  }
  if (!count && loginMs === undefined && !details && instanceMs === undefined)
    return [];
  const rows = ["[접속 진단 · 이번 실행 로그 범위]"];
  if (loginMs !== undefined)
    rows.push("로그인 서버 연결 " + attempts + "회 · 마지막 " + loginMs + "ms");
  if (count) {
    rows.push("비정상 접속 해제 " + count + "회 · 마지막 " + last);
    for (const r of reasons)
      rows.push(
        "해제 사유 " + r.time + " · " + r.text +
          (r.count > 1 ? " (" + r.count + "회)" : ""),
      );
  }
  if (details) rows.push("로그인 서버에서 인스턴스 정보 수신");
  if (instanceMs !== undefined)
    rows.push(
      (recovered ? "재접속 확인 · " : "") +
        "인스턴스 연결 " +
        instanceMs +
        "ms",
    );
  else if (count)
    rows.push(
      "해제 후 인스턴스 연결 미확인 · 접속이 계속 안 되면 게임만 종료한 뒤 런처에서 다시 시작해 주세요.",
    );
  else rows.push("인스턴스 연결 미확인");
  return rows;
}
