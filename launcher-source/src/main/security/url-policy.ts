import path from "node:path";

// Different purposes have different limits. Links in a post may lead anywhere
// on the web, while downloaded executables and fetched posts may not.
function webUrl(raw: unknown, protocols: readonly string[]) {
  if (typeof raw !== "string" || raw.length > 8192 || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || url.username || url.password) return;
  return url;
}

const within = (host: string, domains: readonly string[]) =>
  domains.some((domain) => host === domain || host.endsWith("." + domain));

/** A link that may be handed to the user's browser. */
export const externalUrl = (raw: unknown) =>
  webUrl(raw, ["https:", "http:"])?.href;

/** A page that may open inside a login window. Verification providers vary. */
export function isLoginPopupUrl(raw: string) {
  // Verification can open a blank window before submitting a form into it.
  if (raw === "" || raw === "about:blank") return true;
  const url = webUrl(raw, ["https:"]);
  return !!url && !url.port;
}

/** Starter links carry a login token, so only Kakao pages may send them.
 * A blank popup or frame reports the origin that opened it. */
export function isStarterOrigin(origin: string | undefined) {
  const url = webUrl(origin, ["https:"]);
  return !!url && !url.port && within(url.hostname, ["kakaogames.com", "kakao.com", "daum.net"]);
}

// Networks used by the official clients, depending on region and service.
const PATCH_DOMAINS = [
  "kakaogames.com",
  "gamecdn.net",
  "poecdn.com",
  "pathofexile.com",
  "pathofexile2.com",
];

/** Patch files include executables and carry no published hash. Accept only
 * the official networks, always over TLS. */
export function patchUrl(raw: unknown) {
  const url = webUrl(raw, ["https:", "http:"]);
  if (!url || url.port || !within(url.hostname, PATCH_DOMAINS)) return;
  url.protocol = "https:";
  return url.href;
}

/** Redirects must stay in the same networks without a downgrade. */
export function checkPatchRedirect(options: Record<string, unknown>) {
  if (String(options.protocol) !== "https:" || !patchUrl(options.href))
    throw new Error("허용되지 않은 패치 서버로 이동해 다운로드를 중단했습니다.");
}

const NEWS_DOMAINS = [
  "pathofexile.com",
  "pathofexile2.com",
  "kakaogames.com",
  "nerdhead-lab.github.io",
];

/** Posts come from the official forums, or from a list we already fetched. */
export function isNewsUrl(raw: unknown, listed: boolean) {
  const url = webUrl(raw, ["https:"]);
  return !!url && !url.port && (listed || within(url.hostname, NEWS_DOMAINS));
}

/** Resolve a relative file without leaving its folder. */
export function inside(root: string, relative: string) {
  if (!root || relative.includes("\0")) return;
  const base = path.resolve(root);
  const file = path.resolve(base, relative);
  return file.startsWith(base + path.sep) ? file : undefined;
}
