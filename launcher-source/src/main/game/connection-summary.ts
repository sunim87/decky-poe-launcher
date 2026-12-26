const request =
  /^(?:Async )?Connecting to (?:[\w-]+\.)*login\.pathofexile2?\.com\b/i;
const connected =
  /^Connected to (?:[\w-]+\.)*login\.pathofexile2?\.com in (\d{1,7})ms\.?$/i;
const details = /^Got Instance Details from login server\b/i;
const transfer = /^(?:Async )?Connecting to instance server at /i;
const instance = /^Connect time to instance server was (\d{1,7})ms\b/i;
const drop = /^Abnormal[ \t]+disconnect[ \t]*:/i;
const phaseLabels = {
  unknown: "단계 미확인",
  pending: "로그인 서버 연결 시도 중",
  connected: "로그인 서버 연결 후",
  details: "인스턴스 정보 수신 후",
  transfer: "인스턴스 연결 시도 중",
  entered: "인스턴스 연결 후",
};

function connectionText(message: string) {
  return message.replace(tagged, "");
}
const tagged = /^\[(?:Login|Network|Socket|Auth)\][ \t]+/i;

// Only match a server message at the start of a client row, never chat.
const network =
  /^(?:(?:failed|unable) to (?:connect to |authenticat|resolve )|(?:the |your |an )?(?:login|authentication|session|connection|network|socket|existing connection|unexpected disconnection|game server|realm|server is)\b|(?:invalid|expired) (?:login |authentication |session )?(?:token|ticket|credentials|session)\b|(?:this |your )?account (?:has been |is )|(?:you are |you were |you have been )?(?:not logged in|already logged in|logged in from another location)|(?:WSA|ECONN|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)|(?:the |this )?operation (?:requires |cannot be performed because this instance)|로그인|인증|서버(?:와의|에 대한)? (?:접속|연결)|(?:접속|연결)(?:이|에) |인스턴스 서버|세션이 )/i;

// A disconnect may also be next to an unrelated error, or look like a
// storage failure. Keep its raw text out of *all* other report sections.
export function isConnectionDetail(line: string) {
  if (
    /\bAbnormal\s+disconnect\s*:|\b(?:Connected|Connecting) to (?:instance server at |(?:[\w-]+\.)*login\.pathofexile2?\.com\b)/i.test(
      line,
    )
  )
    return true;
  const row =
    /\[(?:INFO|DEBUG|WARN|ERROR|CRIT) Client(?: \d+)?\][ \t]+(.+)/i.exec(line);
  if (!row) return false;
  const msg = connectionText(row[1]);
  return (
    tagged.test(row[1]) ||
    details.test(msg) ||
    instance.test(msg) ||
    network.test(msg)
  );
}

// Keep literal game messages, never free-form names, addresses, URLs, or
// authentication parameters. Unknown text is masked even without a label.
const phrases = [
  /HTTP(?:\/[12](?:\.[01])?)? (?:status )?[45]\d\d(?: Unauthorized| Forbidden| Too Many Requests| Service Unavailable| Gateway Timeout| Bad Gateway)?/i,
  /(?:unauthorized|forbidden|too many (?:login attempts|requests)|invalid (?:session|authentication) ticket|KOE\d{3})/i,
  /(?:failed|unable) to (?:authenticate(?: with (?:the )?server)?|resolve (?:host|login server|hostname))/i,
  /(?:(?:socket |network )?error(?: code)?|WSA(?:GetLastError)?|오류 코드)[:= ]{1,3}(?:100(?:5[0-5]|60|61|65)|1100[1-4])/i,
  /(?:login|authentication|network|socket) (?:error|failure|timeout)/i,
  /(?:WSAE(?:CONN(?:ABORTED|RESET|REFUSED)|TIMEDOUT|HOSTUNREACH|NETUNREACH)|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)/i,
  /(?:로그인|인증) (?:실패|오류|시간 초과)/,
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
  /(?:(?:로그인|인스턴스|게임) )?(?:서버(?:와의|에 대한)? )?(?:접속|연결)이 (?:예기치 (?:못하게|않게) )?(?:해제되었|해제됐|끊어졌|종료되었|종료됐)습니다/,
  /예기치 (?:못한|않은) (?:접속 해제|연결 끊김|오류)가 발생했습니다/,
  /(?:(?:로그인|인스턴스|게임) )?(?:서버|인스턴스)(?:에|와의)? (?:연결|접속)(?:할 수 없습니다|에 실패(?:했|하였)습니다|하지 못했습니다)/,
  /(?:(?:로그인|접속|인증) )?(?:로그인|세션|인증|접속|연결|작업|요청|시간|토큰)(?: 시간이|이|에)? (?:만료되었습니다|초과되었습니다|실패(?:했|하였)습니다|유효하지 않습니다)/,
  /(?:다른 위치에서 로그인하여|너무 많은 작업을 빠르게 수행하여) 접속이 해제되었습니다/,
];
const safePhrase = new RegExp(
  "^(?:" + phrases.map((p) => p.source).join("|") + ")(?=[\\s.!,:;()]|$)",
  "i",
);

function disconnectReason(raw: string) {
  const reason = raw.slice(0, 512).trim();
  if (!reason) return "로그에 사유 없음";
  // Raw arguments and headers may contain a second apparent error. Do not
  // inspect any part of that block, even if it resembles a known message.
  const normal = reason.replace(/[ \t]+/g, " ");
  const message = normal
    .split(
      /--kakao\b|(?:kakaogamesstarter|daumgamestarter)\b|:\/\/|\b(?:authorization|cookie|bearer|password|passwd|spawnargs)\b/i,
      1,
    )[0]
    .trimEnd();
  const first = safePhrase.exec(message)?.[0];
  if (!first) return "[…] (미인식 사유)";
  let shown = first;
  let tail = message.slice(first.length);
  // Keep only complete known fragments. A hidden address or account can
  // separate the generic failure from the actionable error after it.
  for (const sep of tail.matchAll(/[.!:;,] | - | \(/g)) {
    const after = tail.slice(sep.index + sep[0].length);
    const next = safePhrase.exec(after)?.[0];
    if (!next) continue;
    const gap = tail.slice(0, sep.index);
    if (
      gap &&
      !/^(?:[.!:,;]? (?:(?:for )?(?:account|user|username|email|계정|이메일|사용자)(?:\s|=|:)|at |to ))/i.test(
        gap,
      )
    )
      continue;
    shown += gap
      ? (/^[.!]/.test(gap) ? gap[0] : "") + " […] · "
      : sep[0] === " ("
        ? " · "
        : sep[0];
    shown += next;
    tail = after.slice(next.length).replace(/^\)/, "");
    break;
  }
  if (/^[.!](?= |$)/.test(tail)) {
    shown += tail[0];
    tail = tail.slice(1);
  }
  return shown + (tail || raw.length > 512 || message !== normal ? " […]" : "");
}

type Note = { text: string; time: string; count: number };
function remember(list: Note[], text: string, time: string) {
  const index = list.findIndex((n) => n.text === text);
  const count = index < 0 ? 1 : list.splice(index, 1)[0].count + 1;
  list.unshift({ text, time, count });
  if (list.length > 12) list.pop();
}

function session(pid = "") {
  return {
    pid,
    requests: 0,
    connections: 0,
    drops: 0,
    loginDrops: 0,
    firstLogin: "",
    lastLogin: "",
    loginMin: Infinity,
    loginMax: 0,
    delayMin: Infinity,
    delayMax: 0,
    reasons: [] as Note[],
    evidence: [] as Note[],
    phase: "unknown" as keyof typeof phaseLabels,
    pendingRequest: false,
    latestLoginTimed: false,
    lastDrop: "",
    gotDetails: false,
    loginAt: undefined as number | undefined,
    loginMs: undefined as number | undefined,
    instanceMs: undefined as number | undefined,
  };
}

// Called only on report preview, over the bounded log for this launch.
export function connectionSummary(
  text: string,
  scope: "full" | "head" | "tail" = "full",
): string[] {
  let s = session();
  const event =
    /^\d{4}\/\d\d\/\d\d (\d\d:\d\d:\d\d) (\d{1,12}) [\da-f]+ \[(?:INFO|DEBUG|WARN|ERROR|CRIT) Client (\d+)\][ \t]+(.+)$/gim;
  for (const [, time, tick, client, raw] of text.matchAll(event)) {
    const msg = connectionText(raw);
    const login = connected.exec(msg);
    if (login || request.test(msg)) {
      // Never present a different process's successful connection as a retry.
      if (s.pid !== client) s = session(client);
      s.pendingRequest = !login;
      s.latestLoginTimed = !!login;
      s.gotDetails = false;
      s.instanceMs = undefined;
      if (login) {
        s.connections++;
        s.firstLogin ||= time;
        s.lastLogin = time;
        s.loginAt = Number(tick);
        s.loginMs = Number(login[1]);
        s.loginMin = Math.min(s.loginMin, s.loginMs);
        s.loginMax = Math.max(s.loginMax, s.loginMs);
        s.phase = "connected";
      } else {
        s.requests++;
        s.loginAt = undefined;
        s.phase = "pending";
      }
      continue;
    }
    if (s.pid && client !== s.pid) continue;
    const entered = instance.exec(msg);
    const disconnected = drop.exec(msg);
    if (details.test(msg)) {
      s.pendingRequest = false;
      s.gotDetails = true;
      s.instanceMs = undefined;
      s.phase = "details";
    } else if (transfer.test(msg)) {
      s.pendingRequest = false;
      s.instanceMs = undefined;
      s.phase = "transfer";
    } else if (entered) {
      s.pendingRequest = false;
      s.instanceMs = Number(entered[1]);
      s.phase = "entered";
    } else if (disconnected) {
      s.drops++;
      remember(
        s.reasons,
        disconnectReason(msg.slice(disconnected[0].length)),
        time,
      );
      const delta = s.loginAt === undefined ? -1 : Number(tick) - s.loginAt;
      if (s.phase === "connected") {
        s.loginDrops++;
        if (delta >= 0) {
          s.delayMin = Math.min(s.delayMin, delta);
          s.delayMax = Math.max(s.delayMax, delta);
        }
      }
      s.lastDrop =
        time +
        " · " +
        phaseLabels[s.phase] +
        (delta >= 0 ? " · 로그인 서버 연결부터 " + delta + "ms" : "");
      s.loginAt = s.instanceMs = undefined;
      s.gotDetails = false;
      s.phase = "unknown";
    } else if (
      (tagged.test(raw) || network.test(msg)) &&
      safePhrase.test(msg)
    ) {
      remember(s.evidence, disconnectReason(msg), time);
    } else continue;
    s.pid = client;
  }
  if (!s.pid) return [];
  const rows = [
    scope === "head"
      ? "[접속 진단 · 이번 실행 첫 64KiB만 확인 · 이후 경과 미확인]"
      : scope === "tail"
        ? "[접속 진단 · 이번 실행 최근 256KiB]"
        : "[접속 진단 · 이번 실행 로그 범위]",
  ];
  if (s.requests && (s.pendingRequest || s.requests > s.connections))
    rows.push(
      "로그인 서버 연결 시도 " +
        s.requests +
        "회" +
        (s.pendingRequest ? " · 마지막 연결 완료 미확인" : ""),
    );
  if (s.loginMs !== undefined)
    rows.push(
      "로그인 서버 연결 " +
        s.connections +
        (s.latestLoginTimed ? "회 · 마지막 " : "회 · 이전 성공 ") +
        s.loginMs +
        "ms" +
        (s.loginMin !== s.loginMax
          ? " · 범위 " + s.loginMin + "~" + s.loginMax + "ms"
          : "") +
        (s.firstLogin === s.lastLogin
          ? " · " + s.firstLogin
          : " · " + s.firstLogin + "~" + s.lastLogin),
    );
  if (s.drops)
    rows.push("비정상 접속 해제 " + s.drops + "회 · 마지막 " + s.lastDrop);
  if (s.loginDrops) {
    const delay = s.delayMin === s.delayMax
      ? s.delayMin
      : s.delayMin + "~" + s.delayMax;
    rows.push(
      "인스턴스 정보 수신 전 해제 " +
        s.loginDrops +
        "회" +
        (Number.isFinite(s.delayMin) ? " · 연결 후 " + delay + "ms" : ""),
    );
  }

  const outcome: string[] = [];
  if (s.gotDetails) outcome.push("로그인 서버에서 인스턴스 정보 수신");
  if (s.instanceMs !== undefined)
    outcome.push(
      (s.drops ? "재접속 확인 · " : "") +
        "인스턴스 연결 " +
        s.instanceMs +
        "ms",
    );
  else if (scope === "head") outcome.push("실행 초반 인스턴스 연결 미확인");
  else if (s.drops)
    outcome.push(
      "해제 후 인스턴스 연결 미확인 · 접속이 계속 안 되면 게임만 종료한 뒤 런처에서 다시 시작해 주세요.",
    );
  else outcome.push("인스턴스 연결 미확인");

  let budget = 650 - [...rows, ...outcome].join("\n").length;
  function append(label: string, note: Note) {
    const row =
      label +
      " " +
      note.time +
      " · " +
      note.text +
      (note.count > 1 ? " (" + note.count + "회)" : "");
    if (row.length + 1 <= budget) {
      rows.push(row);
      budget -= row.length + 1;
    }
  }
  // Prefer a specific login error over a third older, generic disconnect.
  const reasons = s.reasons.slice(0, 3);
  const evidence = s.evidence.filter(
    (n) => !reasons.some((r) => r.text === n.text),
  );
  if (reasons[0]) append("해제 사유", reasons[0]);
  if (evidence[0]) append("접속 단서", evidence[0]);
  for (const note of reasons.slice(1)) append("해제 사유", note);
  if (evidence[1]) append("접속 단서", evidence[1]);
  return [...rows, ...outcome];
}
