// Called only on report preview. Parse the already bounded current run,
// returning fixed labels and numeric evidence only (no server or chat text).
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
  const event =
    /^\d{4}\/\d\d\/\d\d (\d\d:\d\d:\d\d) (\d+) [\da-f]+ \[(?:INFO|DEBUG|WARN|ERROR) Client (\d+)\] (.+)$/gim;
  for (const [, time, tick, client, msg] of text.matchAll(event)) {
    const login =
      /^Connected to (?:[\w-]+\.)*login\.pathofexile2?\.com in (\d+)ms\.?$/i.exec(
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
    const instance = /^Connect time to instance server was (\d+)ms/i.exec(msg);
    if (instance) {
      pid = client;
      instanceMs = Number(instance[1]);
      recovered = count > 0;
      continue;
    }
    if (!/^Abnormal disconnect\s*:/i.test(msg)) continue;
    pid = client;
    count++;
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
  if (count) rows.push("비정상 접속 해제 " + count + "회 · 마지막 " + last);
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
