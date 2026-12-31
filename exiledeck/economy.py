"""POE2 exchange estimates, adapted from ExileDeck's _ninja_quote (MIT).

Only public league/category overviews leave the device. No item, trade session,
search query or character data is sent to a server.
"""
from __future__ import annotations

from functools import lru_cache
from http.client import HTTPSConnection, HTTPException
import json
from pathlib import Path
from time import monotonic
from unicodedata import normalize
from urllib.parse import urlencode


_HOST = "poe.ninja"
_BASE = "/poe2/api/"
_LIMIT = 512 * 1024
_retry_at = 0
_UNITS = {"exalted": "엑잘티드 오브", "chaos": "카오스 오브", "divine": "신성한 오브"}

# The other exchange items contain the word "Orb" or "Rune" in their name.
_OTHER_CURRENCY = {
    "Scroll of Wisdom", "Glassblower's Bauble", "Gemcutter's Prism", "Arcanist's Etcher",
    "Blacksmith's Whetstone", "Armourer's Scrap", "Hinekora's Lock", "Mirror of Kalandra",
    "Regal Shard", "Transmutation Shard", "Chance Shard", "Artificer's Shard",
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
}


def _resolve(name):
    # Two different runes share this translation. Never guess between them.
    if name == "분해의 수호하는 룬":
        raise ValueError("같은 한글 이름을 쓰는 룬이 두 종류 있어 시세를 구분할 수 없습니다.")
    if name in ("Warding Rune of Salvaging", "Warding Rune of Disintegration"):
        return "Runes", name
    # Use the parser's local translations. Don't retain the catalog after lookup.
    try:
        aliases = json.loads(Path(__file__).with_name("ko.json").read_text(encoding="utf8"))["ITEM"]
    except (OSError, ValueError, KeyError, TypeError):
        raise ValueError("한국어 아이템 이름표를 읽을 수 없습니다.") from None
    english = aliases.get(name) or (name if name in aliases.values() else "")
    if "Orb" in english.split() or english in _OTHER_CURRENCY:
        return "Currency", english
    if "Rune" in english.split() or english in _OTHER_RUNES:
        return "Runes", english
    return None


def _get(path):
    # Fixed HTTPS host and no redirects, cookie jar or browser dependencies.
    global _retry_at
    if monotonic() < _retry_at:
        raise ValueError("poe.ninja 조회 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.")
    conn = HTTPSConnection(_HOST, timeout=4)
    try:
        conn.request("GET", _BASE + path, headers={"User-Agent": "DeckyPOELauncher/ExileDeck-beta"})
        response = conn.getresponse()
        if response.status == 429:
            retry = response.getheader("Retry-After", "")
            seconds = int(retry) if isinstance(retry, str) and retry.isascii() and retry.isdigit() and len(retry) < 8 else 60
            _retry_at = monotonic() + seconds + 1
            raise ValueError("poe.ninja 조회 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.")
        if response.status != 200:
            raise ValueError(f"poe.ninja 시세 조회에 실패했습니다 (HTTP {response.status}).")
        raw = response.read(_LIMIT + 1)
        if len(raw) > _LIMIT:
            raise ValueError("poe.ninja 응답이 너무 큽니다.")
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            data = None
        if not isinstance(data, dict):
            raise ValueError("poe.ninja 응답을 읽을 수 없습니다.")
        return data
    except (OSError, HTTPException):
        raise ValueError("poe.ninja에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.") from None
    finally:
        conn.close()


@lru_cache(maxsize=1)
def _league_names(bucket):
    rows = _get("data/index-state").get("economyLeagues")
    names = []
    for row in rows[:128] if isinstance(rows, list) else ():
        name = row.get("name") if isinstance(row, dict) and not row.get("isPrivate") else None
        if isinstance(name, str) and 0 < len(name) <= 80 and name.isprintable() and name not in names:
            names.append(name)
    if not names:
        raise ValueError("poe.ninja에서 POE2 리그 목록을 가져오지 못했습니다.")
    return tuple(names)


_known = ()


def leagues() -> list[str]:
    global _known
    _known = _league_names(monotonic() // 900)
    return list(_known)


def trade_league(name):
    # A temporary exchange outage should not prevent trade in a verified league.
    if name == "Standard":
        return True
    try:
        return name in leagues()
    except ValueError:
        if name in _known:
            return True
        raise


def _positive(value):
    # Limit corrupt exchange data before division or stack multiplication.
    return type(value) in (int, float) and 1e-16 < value < 1e16


@lru_cache(maxsize=4)
def _prices(league, category, bucket):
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
    values = {row["id"]: row["primaryValue"] for row in lines if isinstance(row, dict)
              and isinstance(row.get("id"), str) and _positive(row.get("primaryValue"))}
    names = {row["name"]: row["id"] for row in items + base if isinstance(row, dict)
             and isinstance(row.get("name"), str) and isinstance(row.get("id"), str)}
    return names, rates, values


def quote(name: str, league: str, stack: int = 1) -> dict | None:
    """Return one-unit and stack estimates, or None for an unrecognised item."""
    name = " ".join(normalize("NFC", name).split())
    resolved = _resolve(name)
    if not resolved:
        return None
    category, english = resolved
    if type(stack) is not int or not 1 <= stack <= 1_000_000:
        raise ValueError("아이템 중첩 개수를 확인해 주세요.")
    if league not in leagues():
        raise ValueError("poe.ninja에서 제공하는 POE2 리그를 선택해 주세요.")
    names, rates, values = _prices(league, category, monotonic() // 300)
    ident = names.get(english)
    unit = next((key for key in _UNITS if key != ident and key in rates), None)
    value = 1 / rates[ident] if ident in rates else values.get(ident)
    if unit and value and _positive(value * rates[unit] * stack):
        amount = float(value * rates[unit])
        return {"currency": _UNITS[unit], "amount": amount, "total": amount * stack, "league": league}
    raise ValueError("선택한 리그에 이 아이템의 poe.ninja 시세가 없습니다.")
