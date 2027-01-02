"""POE2 exchange estimates. See README for source attribution.

Only public league/category overviews leave the device. No item, trade session,
search query or character data is sent to a server.
"""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager, suppress
from decimal import Decimal
from functools import wraps
from http.client import HTTPSConnection, HTTPException
from itertools import chain
import json
from math import ceil
from pathlib import Path
import socket
import ssl
from threading import Event, Timer
from time import time
from unicodedata import normalize
from urllib.parse import urlencode

from . import monotonic
from .items import official_only, trade_material


_HOST = "poe.ninja"
_BASE = "/poe2/api/"
_LIMIT = 512 * 1024
_TOTAL = 30  # Seconds for one exchange, however slowly it arrives.
USER_AGENT = "DeckyPOELauncher/0.1.18 (github.com/sunim87/decky-poe-launcher)"
_retry_at = 0
_UNITS = {"exalted": "엑잘티드 오브", "chaos": "카오스 오브", "divine": "신성한 오브"}
_CORE_NAMES = {"exalted": "Exalted Orb", "chaos": "Chaos Orb", "divine": "Divine Orb"}
_CORE_IDS = {name: key for key, name in _CORE_NAMES.items()}

# The other exchange items contain the word "Orb" or "Rune" in their name.
_OTHER_CURRENCY = {
    "Scroll of Wisdom", "Glassblower's Bauble", "Gemcutter's Prism", "Arcanist's Etcher",
    "Blacksmith's Whetstone", "Armourer's Scrap", "Hinekora's Lock", "Mirror of Kalandra",
    "Regal Shard", "Transmutation Shard", "Chance Shard", "Artificer's Shard", "Mark of Silas",
    "Ancient Infuser", "Core Destabiliser", "Crystallised Corruption", "Vaal Arcanist's Infuser",
    "Vaal Armourer's Infuser", "Vaal Blacksmith's Infuser", "Vaal Catalysing Infuser",
    "Vaal Siphoner", "Cryptic Key",
}
_OTHER_RUNES = {
    "Emergent Possibility", "Emergent Vigour", "Emergent Instinct", "Emergent Protection",
    "Aldur's Legacy", "Breath of Aldur", "Betrayal of Aldur", "Astrid's Creativity",
    "Passion of Aldur", "Ire of Aldur", "Cadigan's Epiphany", "Kolr's Hunt",
    "Medved's Tending", "Serle's Triumph", "Thrud's Might", "Uhtred's Sidereus",
    "Vorana's Carnage", "Katla's Gloom",
    "Carved Cunning", "Carved Majesty", "Carved Mischief", "Carved Tenacity", "Raven-Touched Shard",
}


def _resolve(name, *, korean=False):
    material = trade_material(name)
    if material:
        return "TradeOnly", material[0] if korean else material[1]
    # Two different runes share this translation. Never guess between them.
    if name == "분해의 수호하는 룬":
        raise ValueError("같은 한글 이름을 쓰는 룬이 두 종류 있어 시세를 구분할 수 없습니다.")
    if name in ("Warding Rune of Salvaging", "Warding Rune of Disintegration"):
        if korean:
            raise ValueError("같은 한글 이름을 쓰는 룬이 두 종류 있어 시세를 구분할 수 없습니다.")
        return "Runes", name
    # Use the parser's local translations. Don't retain the catalog after lookup.
    try:
        aliases = json.loads(Path(__file__).with_name("ko.json").read_text(encoding="utf8"))["ITEM"]
    except (OSError, ValueError, KeyError, TypeError):
        raise ValueError("한국어 아이템 이름표를 읽을 수 없습니다.") from None
    aliases.update({"하위 충전 룬": "Lesser Charging Rune", "실라스의 징표": "Mark of Silas"})
    english = aliases.get(name) or (name if name in aliases.values() else "")
    label = english
    if korean:
        options = [ko for ko, en in aliases.items() if en == english]
        if len(options) != 1:
            return None
        label = options[0]
    if "Orb" in english.split() or english in _OTHER_CURRENCY:
        return "Currency", label
    if "Rune" in english.split() or english in _OTHER_RUNES:
        return "Runes", label
    if official_only(english):
        return "TradeOnly", label
    return None


class RetryLater(ValueError):
    """Pass the wait separately so callers can display a local countdown."""
    def __init__(self, message, retry_after, since=None):
        self.message = message
        # Subtracting clock readings can add a tiny fraction to a whole number.
        self.retry_after = max(1, ceil(retry_after - 1e-6))
        # The reply can reach the screen much later, for example after a suspend.
        self.retry_at = (time() if since is None else since) + self.retry_after
        super().__init__(f"{message} {self.retry_after}초 후 다시 시도해 주세요.")


def _http_date(value):
    from datetime import timezone
    from email.utils import parsedate_to_datetime
    if isinstance(value, str) and value:
        try:
            stamp = parsedate_to_datetime(value)
            # Legacy HTTP asctime dates omit GMT but still use UTC.
            if stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=timezone.utc)
            return stamp.timestamp()
        except (ValueError, TypeError, OverflowError, OSError):
            pass
    return None


_MAX_RETRY = 9_999_999  # Longer waits are cut to this, never to a shorter default.


def retry_seconds(response):
    retry = response.getheader("Retry-After", "")
    if isinstance(retry, str):
        retry = retry.strip()
        if retry.isascii() and retry.isdigit():
            seconds = retry.lstrip("0") or "0"
            return max(1, int(seconds)) if len(seconds) < 8 else _MAX_RETRY
        until = _http_date(retry)
        if until is not None:
            # Prefer server time, falling back to device time for a missing or bad Date.
            date = _http_date(response.getheader("Date", ""))
            return min(_MAX_RETRY, max(1, ceil(until - (time() if date is None else date))))
    return 60


def tls_options():
    # Decky's bundled OpenSSL can point at /usr/lib/ssl, absent on SteamOS.
    paths = ssl.get_default_verify_paths()
    if paths.cafile or paths.capath:
        return {}
    bundle = next((path for path in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
                                     "/etc/pki/tls/certs/ca-bundle.crt") if Path(path).is_file()), None)
    if not bundle:
        return {}
    try:
        return {"context": ssl.create_default_context(cafile=bundle)}
    except OSError:
        raise ValueError("시스템 인증서 목록을 열 수 없습니다. SteamOS 업데이트를 확인해 주세요.") from None


def read_body(response, limit):
    """Return at most limit + 1 bytes, or None if the connection ended early."""
    raw = response.read(limit + 1)
    # A sized read reports an early EOF only in the remaining Content-Length,
    # which is None for a chunked reply or one without a length.
    missing = response.length
    return None if len(raw) <= limit and type(missing) is int and missing > 0 else raw


@contextmanager
def time_limit(conn, seconds):
    """End a whole exchange after this many seconds.

    The socket timeout restarts with every received byte, so a reply that only
    trickles in could otherwise hold the single lookup lock for hours.
    """
    conn.connect()
    sock = conn.sock  # The response keeps reading it after http.client lets go.
    expired = Event()

    def stop():
        expired.set()
        with suppress(OSError, TypeError):
            # Not SSLSocket.shutdown(), which would drop the TLS state still in use.
            socket.socket.shutdown(sock, socket.SHUT_RDWR)

    timer = Timer(seconds, stop)
    timer.daemon = True
    timer.start()
    try:
        yield
    except RetryLater:
        raise
    except (OSError, HTTPException, ValueError):
        if expired.is_set():
            raise TimeoutError from None
        raise
    finally:
        timer.cancel()


def _get(path):
    # Fixed HTTPS host and no redirects, cookie jar or browser dependencies.
    global _retry_at
    wait = ceil(_retry_at - monotonic())
    if wait > 0:
        raise RetryLater("poe.ninja 조회 한도 또는 서버 대기 중입니다.", wait)
    conn = HTTPSConnection(_HOST, timeout=4, **tls_options())
    try:
        with time_limit(conn, _TOTAL):
            conn.request("GET", _BASE + path, headers={"User-Agent": USER_AGENT})
            response = conn.getresponse()
            if response.status == 429 or 500 <= response.status < 600:
                wait = retry_seconds(response) + 1
                _retry_at = monotonic() + wait
                reason = "조회 한도에 도달했습니다" if response.status == 429 else f"서버가 응답할 수 없습니다 (HTTP {response.status})"
                raise RetryLater(f"poe.ninja {reason}.", wait)
            if response.status != 200:
                raise ValueError(f"poe.ninja 시세 조회에 실패했습니다 (HTTP {response.status}).")
            raw = read_body(response, _LIMIT)
            if raw is None:
                raise ValueError("poe.ninja 응답을 끝까지 받지 못했습니다. 다시 조회해 주세요.")
            if len(raw) > _LIMIT:
                raise ValueError("poe.ninja 응답이 너무 큽니다.")
            try:
                data = json.loads(raw)
            except (ValueError, RecursionError):
                data = None
            if not isinstance(data, dict) or data.get("error"):
                raise ValueError("poe.ninja 응답을 읽을 수 없습니다.")
            return data
    except ssl.SSLCertVerificationError:
        raise ValueError("poe.ninja 인증서 확인에 실패했습니다. 기기 날짜와 시간을 확인해 주세요.") from None
    except socket.gaierror:
        raise ValueError("poe.ninja 주소를 찾지 못했습니다. 네트워크와 DNS 설정을 확인해 주세요.") from None
    except TimeoutError:
        raise ValueError("poe.ninja 연결 시간이 초과됐습니다. 잠시 후 다시 조회해 주세요.") from None
    except ssl.SSLError:
        raise ValueError("poe.ninja와 보안 연결을 맺지 못했습니다. 기기 시간과 인증서를 확인해 주세요.") from None
    except (OSError, HTTPException):
        raise ValueError("poe.ninja에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.") from None
    finally:
        conn.close()


def valid_name(name):
    return isinstance(name, str) and 0 < len(name) <= 80 and name.isprintable() and name.strip() == name


def timed_cache(*, maxsize, seconds, clock, cache_if=None):
    """Bounded LRU for serialized lookups. Hits never renew the original expiry."""
    def decorate(fetch):
        entries = OrderedDict()

        @wraps(fetch)
        def lookup(*key):
            started = clock()
            if key in entries:
                expires, value = entries[key]
                if started < expires:
                    entries.move_to_end(key)
                    return value
                del entries[key]
            value = fetch(*key)
            finished = clock()
            # A suspended request can resume long after the quote has expired.
            if finished - started >= seconds:
                raise ValueError("조회 중 정보가 만료됐습니다. 다시 조회해 주세요.")
            if cache_if and not cache_if(value):
                return value
            # Expiry is independent of access order. A recent hit may expire
            # before the oldest live entry, which should remain usable.
            for stale in [k for k, (until, _) in entries.items() if until <= finished]:
                del entries[stale]
            entries[key] = (finished + seconds, value)
            if len(entries) > maxsize:
                entries.popitem(last=False)
            return value

        def forget_if(match):
            for stale in [k for k in entries if match(k)]:
                del entries[stale]

        lookup.cache_clear = entries.clear
        lookup.forget_if = forget_if
        return lookup
    return decorate


@timed_cache(maxsize=1, seconds=900, clock=lambda: monotonic())
def _league_names():
    rows = _get("data/index-state").get("economyLeagues")
    names = []
    for row in rows[:128] if isinstance(rows, list) else ():
        name = row.get("name") if isinstance(row, dict) and not row.get("isPrivate") else None
        if valid_name(name) and name not in names:
            names.append(name)
    if not names:
        raise ValueError("poe.ninja에서 POE2 리그 목록을 가져오지 못했습니다.")
    return tuple(names)


def leagues() -> list[str]:
    return list(_league_names())


def _positive(value):
    # Limit corrupt exchange data before division or stack multiplication.
    return type(value) in (int, float) and 1e-16 < value < 1e16


@timed_cache(maxsize=4, seconds=300, clock=lambda: monotonic())
def _prices(league, category):
    if league not in leagues():
        raise ValueError("poe.ninja에서 제공하는 POE2 리그를 선택해 주세요.")
    query = urlencode({"league": league, "type": category})
    data = _get("economy/exchange/current/overview?" + query)
    core = data.get("core")
    if (not isinstance(core, dict) or not isinstance(core.get("primary"), str)
            or not core["primary"] or not isinstance(core.get("rates"), dict)):
        raise ValueError("poe.ninja에서 리그 기준 환율을 가져오지 못했습니다.")
    items, base, lines = data.get("items"), core.get("items", []), data.get("lines")
    if not all(isinstance(rows, list) for rows in (items, base, lines)):
        raise ValueError("poe.ninja 시세 목록을 읽을 수 없습니다.")
    # core.rates stores units per primary. Other rows are primary per unit.
    rates = {key: val for key, val in core["rates"].items() if _positive(val)}
    rates[core["primary"]] = 1.0
    values = {}
    for row in lines:
        if not isinstance(row, dict):
            continue
        ident, value = row.get("id"), row.get("primaryValue")
        if isinstance(ident, str) and ident and _positive(value):
            if values.setdefault(ident, value) != value:
                values[ident] = None  # Conflicting prices must not depend on response order.
    # Reserve known core IDs even without an active rate. Only infer a missing
    # item label from a real rate, never from an unverified price line.
    by_id = _CORE_NAMES.copy()
    names = {name: key for key, name in by_id.items() if key in rates}
    for row in chain(items, base):
        if not isinstance(row, dict):
            continue
        name, ident = row.get("name"), row.get("id")
        if not isinstance(name, str) or not name.strip() or not isinstance(ident, str) or not ident:
            continue
        # Never choose by feed order when a name maps to multiple items. A core
        # currency has one known ID, even while its own rate is missing.
        if names.setdefault(name, ident) != ident or _CORE_IDS.get(name, ident) != ident:
            names[name] = None
        first = by_id.setdefault(ident, name)
        if first != name:
            # A reused ID is ambiguous both as an item and as an output currency.
            names[first] = names[name] = None
            rates.pop(ident, None)
    return names, rates, values, time()


def quote(name: str, league: str, stack: int = 1, full: int | None = None) -> dict | None:
    """Return one-unit, stack and other full stack estimates, or None for an unrecognised item."""
    name = " ".join(normalize("NFC", name).split())
    resolved = _resolve(name)
    if not resolved:
        return None
    category, english = resolved
    if category == "TradeOnly":
        raise ValueError("이 아이템은 공식 매물 조회만 지원합니다.")
    if type(stack) is not int or not 1 <= stack <= 1_000_000:
        raise ValueError("아이템 중첩 개수를 확인해 주세요.")
    if not valid_name(league):
        raise ValueError("poe.ninja에서 제공하는 POE2 리그를 선택해 주세요.")
    names, rates, values, checked = _prices(league, category)
    ident = names.get(english)
    if ident is None and english in names:
        raise ValueError("poe.ninja의 아이템 이름과 식별 정보가 겹쳐 시세를 구분할 수 없습니다.")
    if ident not in rates and ident in values and values[ident] is None:
        raise ValueError("poe.ninja에 서로 다른 단가가 있어 시세를 확인할 수 없습니다.")
    # Multiply the printed decimals and divide last. Binary products can fall just
    # below a display tie, such as 13 * 1.0005.
    value, divisor = (1, rates[ident]) if ident in rates else (values.get(ident), 1)
    estimates = []
    for unit, label in _UNITS.items():
        if unit == ident or unit not in rates or not value or names.get(_CORE_NAMES[unit]) != unit:
            continue
        exact = Decimal(repr(value)) * Decimal(repr(rates[unit]))
        amount, total, whole = (float(exact * count / Decimal(repr(divisor))) for count in (1, stack, full or stack))
        if _positive(total):
            estimates.append({"currency": label, "amount": amount, "total": total})
            if whole != total and _positive(whole):
                estimates[-1]["fullTotal"] = whole
    if not estimates:
        raise ValueError("선택한 리그에 이 아이템의 poe.ninja 시세가 없습니다.")
    result = dict(estimates[0], league=league, checkedAt=checked)
    if len(estimates) > 1:
        result["alternatives"] = estimates[1:]
    return result
