"""Korean POE2 trade overlay. See README for source attribution.

One manual search + at most one batch of ten listings. No accounts, browser
cookies or background refresh. Cache prices and recognized stats, never sellers.
"""
from collections import Counter
from datetime import datetime
from decimal import Decimal, localcontext
from http.client import HTTPException, HTTPSConnection
from itertools import islice
import json
import os
import re
import socket
import ssl
from statistics import median
from time import time
from unicodedata import normalize
from urllib.parse import quote, urlencode

from . import economy, items, monotonic
from .limits import TradeLimits

_HOSTS = {"kakao": "poe.kakaogames.com", "global": "www.pathofexile.com"}
_WAIT = {}


class UnknownLeague(ValueError):
    """The league has ended or belongs to the other market."""


class LeagueRejected(UnknownLeague, economy.RetryLater):
    """The server refused a league from our list. Its request interval still applies."""


_guard = TradeLimits(os.getenv("DECKY_PLUGIN_SETTINGS_DIR"))
_LISTING_SECONDS = 180
_MAX_COMPLEXITY = 15
_AFFIXES = ("explicit", "fractured", "crafted", "desecrated")
_PERIODS = {"1hour": 3600, "3hours": 10800, "12hours": 43200, "1day": 86400,
            "3days": 259200, "1week": 604800}
_FRAMES = {"Normal": (0,), "Magic": (1,), "Rare": (2, 13), "Unique": (3, 9, 14)}  # 13 and 14 are runic.
_KNOWN_FRAMES = {*range(10), 13, 14}
_CURRENCY_GROUPS = {"exalted_divine": ("exalted", "divine"),
                    "exalted_chaos_divine": ("exalted", "chaos", "divine")}
_BAD = "거래소 응답을 해석하지 못했습니다. 잠시 후 다시 시도해 주세요."
_NO_LEAGUE = "거래소에서 리그를 찾지 못했습니다. 리그 목록을 새로 고쳐 주세요."
_COUNTS = {"type.ilvl", "equipment.total_augment_sockets", "misc.gem_sockets", "map.map_revives"}
# Displayed numbers that can contradict a searched minimum. DPS is only calculated here.
_SCALED = {"equipment.ar", "equipment.ev", "equipment.es", "equipment.ward", "equipment.spirit"}
_DISPLAYED = _SCALED | {"equipment.block", "equipment.crit", "equipment.aps", "map.map_iir", "map.map_packsize",
                        "map.map_rare_monsters", "map.map_magic_monsters", "map.map_bonus"}
_UNITS = {"exalted": "엑잘티드 오브", "divine": "신성한 오브", "chaos": "카오스 오브",
          "regal": "제왕의 오브", "alch": "연금술의 오브", "vaal": "바알 오브",
          "mirror": "칼란드라의 거울", "aug": "확장의 오브", "transmute": "진화의 오브",
          "chance": "기회의 오브", "annul": "소멸의 오브", "fracturing": "분열의 오브",
          "gcp": "세공사의 프리즘", "wisdom": "감정 주문서", "bauble": "유리직공의 방울",
          "whetstone": "대장장이의 숫돌", "scrap": "방어구 장인의 고철",
          "artificers": "숙련공의 오브", "etcher": "신비학자의 식각기", "fracturing-orb": "분열의 오브",
          "hinekoras-lock": "히네코라의 머리카락", "cryptic-key": "난해한 열쇠", "mark-of-silas": "실라스의 징표",
          "lesser-jewellers-orb": "하위 쥬얼러 오브", "greater-jewellers-orb": "상위 쥬얼러 오브",
          "perfect-jewellers-orb": "완벽한 쥬얼러 오브", "chance-shard": "기회의 파편",
          "regal-shard": "제왕의 파편", "transmutation-shard": "진화의 파편", "artificers-shard": "숙련공의 파편"}
for _tier, _label in (("greater", "상위"), ("perfect", "완벽한")):
    for _code in ("exalted", "chaos", "regal", "aug", "transmute"):
        _UNITS[f"{_tier}-{_code}"] = f"{_label} {_UNITS[_code]}"
    for _code in ("chaos", "exalted", "regal"):
        _UNITS[_tier + "-" + _code + "-orb"] = _UNITS[_tier + "-" + _code]
    for _code, _name in (("transmute", "transmutation"), ("aug", "augmentation")):
        _UNITS[_tier + "-orb-of-" + _name] = _label + " " + _UNITS[_code]
for _tier in range(1, 17):
    _UNITS[f"waystone-{_tier}"] = f"경로석 ({_tier}등급)"


def _rejection(raw):
    # The server can echo private input. Show only fixed, localized explanations.
    try:
        message = json.loads(raw)["error"]["message"]
    except (KeyError, TypeError, ValueError, RecursionError):
        message = None
    if isinstance(message, str):
        reason = message.strip().lower()
        if reason.startswith(("unknown item base", "unknown item type", "invalid item type", "알 수 없는 아이템 기본")):
            return "거래소가 장비 기본형을 인식하지 못했습니다. 아이템과 거래소 선택을 확인해 주세요."
        if reason.startswith(("unknown item name", "invalid item name", "알 수 없는 아이템 이름")):
            return "거래소가 아이템 이름을 인식하지 못했습니다. 아이템과 거래소 선택을 확인해 주세요."
        if reason.startswith(("unknown league", "invalid league", "알 수 없는 리그")):
            return _NO_LEAGUE
        if reason.startswith(("unknown stat", "invalid stat", "unknown filter", "invalid filter", "알 수 없는 필터")):
            return "거래소에서 지원하지 않는 검색 조건입니다. 선택한 옵션을 확인해 주세요."
        if "too complex" in reason or "너무 복잡" in reason:
            return "검색 조건이 거래소 허용량보다 많습니다. 옵션을 줄여 주세요."
    return "거래소가 검색을 거부했습니다. 리그와 옵션을 확인해 주세요."


def _lost(market, kind, message):
    """An error without a usable reply, with the wait if the requests already sent have used up a limit."""
    try:
        if kind == "data":
            _guard.check(market, monotonic(), "data")
        else:
            _guard.check(market, monotonic(), "search", "fetch", spacing=_WAIT.get(market, 0))
    except economy.RetryLater as limit:
        return economy.RetryLater(re.sub(r" 잠시 후 다시 (?:조회|시도)해 주세요\.$", "", message) + " 조회 한도에도 도달했습니다.",
                                  limit.retry_after)
    except ValueError:
        pass  # The next request explains a limit that is too small for any search.
    return ValueError(message)


def _request(market, path, body=None):
    kind = path.partition("/")[0]
    conn = HTTPSConnection(_HOSTS[market], timeout=10, **economy.tls_options())
    try:
        with economy.time_limit(conn, economy._TOTAL):
            conn.request("POST" if body else "GET", "/api/trade2/" + path, body=body,
                         headers={"User-Agent": economy.USER_AGENT, "Content-Type": "application/json", "Accept": "application/json"})
            try:
                response = conn.getresponse()
            except (OSError, HTTPException):
                # A sent request may have been counted even if the reply never arrived.
                _guard.record(market, kind, None, monotonic())
                raise
            delay = _guard.record(market, kind, response, monotonic())
            received = time()
            if delay and kind != "data":
                delay = max(delay, _WAIT.get(market, 0) - monotonic())
            if response.status == 429 or 500 <= response.status < 600 or (response.status == 200 and delay > 0):
                reason = "조회 한도에 도달했습니다" if response.status < 500 else f"서버가 응답할 수 없습니다 (HTTP {response.status})"
                raise economy.RetryLater(f"거래소 {reason}.", delay)
            if response.status == 400 and body:
                # The headers already give the refusal and its wait. Explain it, or give
                # up the league, only if the whole body arrived.
                try:
                    raw = economy.read_body(response, 8191)
                except (OSError, HTTPException):
                    raw = None
                reason = _rejection(raw if raw is not None and len(raw) <= 8191 else b"")
                error = LeagueRejected if reason == _NO_LEAGUE else economy.RetryLater
                raise error(f"{reason} (HTTP 400)", delay, received)
            if response.status != 200:
                stage = {"fetch": "매물 상세 조회", "data": "리그 목록 조회"}.get(kind, "검색")
                if response.status in (401, 403) or 300 <= response.status < 400:
                    message = f"거래소가 비로그인 {stage} 요청을 허용하지 않았습니다 (HTTP {response.status})."
                else:
                    message = f"거래소 {stage} 실패 (HTTP {response.status})."
                if delay:
                    raise economy.RetryLater(message, delay)
                raise ValueError(message)
            raw = economy.read_body(response, 1_048_576)
            if raw is None or len(raw) > 1_048_576:
                raise _lost(market, kind, _BAD)
            try:
                data = json.loads(raw)
            except (ValueError, RecursionError):
                raise _lost(market, kind, _BAD) from None
            if not isinstance(data, dict) or data.get("error") or not isinstance(data.get("result"), list):
                raise _lost(market, kind, _BAD)
            return data
    except ssl.SSLCertVerificationError:
        raise ValueError("거래소 인증서 확인에 실패했습니다. 기기 날짜와 시간을 확인해 주세요.") from None
    except socket.gaierror:
        raise ValueError("거래소 주소를 찾지 못했습니다. 네트워크와 DNS 설정을 확인해 주세요.") from None
    except TimeoutError:
        raise _lost(market, kind, "거래소 응답 시간이 초과됐습니다. 잠시 후 다시 조회해 주세요.") from None
    except ssl.SSLError:
        raise _lost(market, kind, "거래소와 보안 연결을 맺지 못했습니다. 기기 시간과 인증서를 확인해 주세요.") from None
    except (OSError, HTTPException):
        raise _lost(market, kind, "거래소에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.") from None
    finally:
        conn.close()


@economy.timed_cache(maxsize=2, seconds=900, clock=lambda: monotonic())
def leagues(market):
    if market not in _HOSTS:
        raise ValueError("거래소를 다시 선택해 주세요.")
    _guard.check(market, monotonic(), "data")
    names = {}
    ambiguous = set()
    for row in _request(market, "data/leagues")["result"][:128]:
        if not isinstance(row, dict) or row.get("realm") != "poe2" or row.get("isPrivate"):
            continue
        ident, label = row.get("id"), row.get("text")
        if economy.valid_name(ident) and ident not in (".", "..") and economy.valid_name(label):
            if names.setdefault(ident, label) != label:
                ambiguous.add(ident)
                names[ident] = ident
    if not names:
        raise _lost(market, "data", "선택한 거래소에서 POE2 리그 목록을 가져오지 못했습니다.")
    # A season missing from a valid list has ended. Its cached offers must not return.
    _listings.forget_if(lambda key: key[0] == market and key[1] != "Standard" and key[1] not in names)
    if market == "kakao":
        # Kakao sometimes localizes only the regular season, leaving its HC ID as text.
        for ident, label in names.items():
            if (label == ident and ident.startswith("HC ") and ident[3:] in names
                    and ident not in ambiguous and ident[3:] not in ambiguous):
                names[ident] = "하드코어 " + names[ident[3:]]
    # A translated label is also used to verify the league on each listing.
    labels = Counter(names.values())
    return {ident: ident if labels[label] > 1 or label in names else label
            for ident, label in names.items()}


def _trade_filters(options):
    if options is None:
        return {}
    if not isinstance(options, dict) or options.keys() - {"currency", "period", "collapse", "feeMax"}:
        raise ValueError("거래소 검색 조건을 다시 선택해 주세요.")
    currency, period, collapse = options.get("currency","any"), options.get("period","any"), options.get("collapse",False)
    if (currency not in ("any","divine","exalted","chaos","regal","vaal","aug","transmute","alch","annul","mirror", *_CURRENCY_GROUPS)
            or period not in ("any", *_PERIODS)
            or type(collapse) is not bool):
        raise ValueError("거래소 검색 조건을 다시 선택해 주세요.")
    filters = {}
    if currency != "any":
        filters["price"] = {"option":currency}
    if period != "any":
        filters["indexed"] = {"option":period}
    if collapse:
        filters["collapse"] = {"option":"true"}
    if "feeMax" in options:
        cap = options["feeMax"]
        if type(cap) is not int or not 1 <= cap <= 1_000_000:
            raise ValueError("골드 수수료 검색 조건을 확인해 주세요.")
        # A maximum alone also returns offers without a fee.
        filters["fee"] = {"min": 1, "max": cap}
    return filters


def _complexity(q):
    """Cost of a search for the trade site, which refuses more than 15 without a login.

    Measured on 2027-01-01. Every condition counts once, and so does the name, each
    filter group and having any filter group. An either-or option costs two extra.
    """
    groups = [group["filters"] for group in q["filters"].values()]
    return (bool(groups) + ("name" in q) + sum(len(group) + 1 for group in groups)
            + sum(len(s["filters"]) + (2 if s["type"] == "count" else 0) for s in q["stats"]))


def _searched_ids(item, selected):
    """The trade ID for each selected option. Two options never share one.

    Desecrated and crafted options normally use the explicit ID. With another
    option already there, keep every one of them under its own source.
    """
    mods = {i: item["mods"][i] for i in selected}
    targets = {i: mod.get("tradeId", mod["id"]) for i, mod in mods.items()}
    counts = Counter(targets.values())
    return {i: mods[i]["id"].partition(".")[0] + "." + target.partition(".")[2] if counts[target] > 1 else target
            for i, target in targets.items()}


def query(item, selected, market, minimums=None, *, broader=False, trade_filters=None):
    # Only catalog names and known stat IDs can reach the trade site.
    filters = []
    either = []
    base = item["baseLabel" if market == "kakao" else "base"]
    if not base:
        raise ValueError("영문 기본형이 여러 개입니다. 카카오 거래소에서 한글 이름으로 조회해 주세요.")
    q = dict(status={"option": "available"}, stats=[dict(type="and", filters=filters)], type=base)
    misc = {} if broader else {"corrupted": {"option": str(item["corrupted"]).lower()}}
    if not broader and item["corrupted"]:
        misc["twice_corrupted"] = {"option": "true" if item.get("twiceCorrupted") else "false"}
    types = {}
    if item["rarity"] == "Gem":
        if item["uncut"]:
            misc = {}
        else:
            for field, key, target in [("level", "gem_level", misc), ("quality", "quality", types)]:
                if item[field] is not None:
                    target[key] = {"min": item[field], "max": item[field]}
    else:
        types["rarity"] = {"option": item["rarity"].lower()}
        for flag in ("mirrored", "sanctified"):
            if item.get(flag):
                misc[flag] = {"option":"true"}
        if item["rarity"] in ("Magic", "Rare", "Unique"):
            misc["identified"] = {"option": "true"}
        if item["rarity"] == "Unique":
            if item["label"] not in items.catalog("unique_bases.json").get(item["baseLabel"], []):
                raise ValueError("고유 이름과 기본형 조합이 거래소 목록에 없습니다. 아이템을 다시 복사해 주세요.")
            q["name"] = item["label" if market == "kakao" else "name"]
    equipment = {}
    properties = {"type": types, "equipment": equipment, "misc": misc, "map": {}}
    searched = _searched_ids(item, selected)
    for index in selected:
        mod = item["mods"][index]
        lower = mod["minimum"] if minimums is None else minimums[index]
        # The JSON body is also the cache key. 80 and 80.0 are the same filter.
        value = {"min": int(lower) if lower == int(lower) else lower}
        if mod.get("reduced"):
            value = {"max": -value["min"]}
        group, _, key = mod["id"].partition(".")
        if group in properties:
            properties[group][key] = value
        elif mod.get("variants"):
            either.append({"type": "count", "value": {"min": 1},
                           "filters": [dict(id=i, value=value) for i in (mod["id"], *mod["variants"])]})
        else:
            filters.append(dict(id=searched[index], value=value))
    q["stats"].extend(either)
    q["filters"] = {name + "_filters": {"filters": group} for name, group in properties.items() if group}
    if trade_filters:
        q["filters"]["trade_filters"] = {"filters": trade_filters}
    excess = _complexity(q) - _MAX_COMPLEXITY
    if excess > 0 and any(f["id"].partition(".")[0] in (*_AFFIXES, "sanctum") for s in q["stats"] for f in s["filters"]):
        # An unidentified item has no options that could match, so this condition is spare.
        misc.pop("identified", None)
        if not misc:
            q["filters"].pop("misc_filters", None)
        excess = _complexity(q) - _MAX_COMPLEXITY
    if excess > 0:
        # Stop before the request. A refusal blocks the next search for a minute.
        if either or trade_filters:
            raise ValueError("거래소 검색 한도를 넘었습니다. 옵션 하나가 여러 조건으로 계산될 수 있습니다. 옵션이나 거래 필터를 줄여 주세요.")
        raise ValueError(f"거래소가 한 번에 받는 조건보다 {excess}개 많습니다. 선택한 조건을 {excess}개 이상 해제한 뒤 다시 조회해 주세요.")
    return json.dumps(dict(query=q, sort={"price": "asc"}))


def most_options(item, market, indices=None, filters=0):
    """The options that fit in one search, or None if all of them do.

    Each of the (up to four) listing filters in use leaves room for fewer options.
    """
    reserved = dict.fromkeys(("price", "indexed", "collapse", "fee")[:filters])

    def fits(indices):
        try:
            query(item, indices, market, trade_filters=reserved)
        except ValueError:
            return False
        return True

    everything = range(len(item["mods"])) if indices is None else indices
    if not everything or not fits([]) or fits(everything):
        return None
    chosen = []

    def order(index):
        # Totals repeat what the single options already ask for. Either-or options cost the most.
        mod = item["mods"][index]
        return mod["id"].startswith("pseudo."), mod["id"] == "type.ilvl", "variants" in mod

    for index in sorted(everything, key=order):
        if fits([*chosen, index]):
            chosen.append(index)
    return sorted(chosen)


@economy.timed_cache(maxsize=12, seconds=_LISTING_SECONDS, clock=lambda: monotonic(),
                     cache_if=lambda q: q["rows"] or not (q.get("excluded") or q.get("matches")))
def _listings(market, league, body, stack_type=None, gear=None, currency=None, collapse=False,
              fee_max=None, period=None, priority=(), checks=(), min_area=None):
    now = monotonic()
    # Do not spend a search while we already know its price fetch must wait.
    _guard.check(market, now, "search", "fetch", not_before=_WAIT.get(market, 0))
    # A valid price must remain available even if its league list has expired.
    metadata = {}
    label = None
    if league != "Standard":
        label = leagues(market).get(league)
        if not label:
            raise UnknownLeague("선택한 거래소에 없는 리그입니다. 리그 목록을 다시 불러와 주세요.")
        metadata["leagueLabel"] = label
        now = monotonic()
        _guard.check(market, now, "search", "fetch")
    # Separate the manual search interval from any server-imposed pause. Set it
    # first, so that a failed search cannot announce an earlier time.
    _WAIT[market] = max(now + 3, _WAIT.get(market, 0))
    try:
        result = _request(market, "search/poe2/" + quote(league, safe=""), body)
        received = monotonic()
    except UnknownLeague:
        # Our list is older than the server's. Fetch a new one on the next request
        # and drop the offers found before the league was refused.
        leagues.forget_if(lambda key: key == (market,))
        _listings.forget_if(lambda key: key[:2] == (market, league))
        raise
    pending = {}
    for ident in result["result"][:100]:
        if not isinstance(ident, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", ident):
            continue
        pending[ident] = None
        if len(pending) == 10:
            break
    total = result.get("total")
    if type(total) is not int or not len(pending) <= total <= 2**53 - 1:
        total = None
    if not pending:
        if result["result"]:
            raise _lost(market, "search", _BAD)  # An unreadable batch is not a cacheable empty search.
        if snapshot := _guard.snapshot(market, received, not_before=_WAIT[market]):
            metadata["rateLimit"] = snapshot
        return {"rows": [], "groups": [], "checkedAt": time(), "matches": total, **metadata}
    if received - now >= _LISTING_SECONDS:
        raise _lost(market, "search", "검색 결과가 만료됐습니다. 다시 조회해 주세요.")
    key = result.get("id")
    if not isinstance(key, str) or not 0 < len(key) <= 4096 or not key.isprintable():
        raise _lost(market, "search", _BAD)
    url = "fetch/" + ",".join(pending) + "?" + urlencode({"query": key, "realm": "poe2"})
    expected_leagues = {league, label or league}
    if market == "kakao":
        expected_leagues.add({"Standard": "스탠다드", "Hardcore": "하드코어"}.get(league, league))
    _guard.check(market, received, "fetch", spacing=_WAIT[market])
    entries = _request(market, url)["result"]
    try:
        offers = _offers(entries, pending, expected_leagues, stack_type, gear, currency, priority, checks, min_area)
    except ValueError as error:
        raise _lost(market, "fetch", str(error)) from None
    if snapshot := _guard.snapshot(market, monotonic(), not_before=_WAIT[market]):
        metadata["rateLimit"] = snapshot
    if len(offers) > len(pending):
        raise _lost(market, "fetch", _BAD)
    if fee_max is not None:
        offers = [(row, seller) for row, seller in offers if 1 <= row.get("fee", 0) <= fee_max]
    checked = time()
    if period:
        offers = [(row, seller) for row, seller in offers
                  if "indexed" in row and 0 <= checked - row["indexed"] <= _PERIODS[period]]
    before_collapse = len(offers)
    if collapse:
        # Keep the first offer in search order. Missing seller names are not a shared account.
        unique = {}
        for pos, (row, seller) in enumerate(offers):
            unique.setdefault(seller if seller is not None else pos, (row, seller))
        offers = list(unique.values())
    result = _summary(offers)
    if before_collapse > len(offers):
        result["collapsed"] = before_collapse - len(offers)
    if len(offers) < len(pending):
        result["excluded"] = len(pending) - len(offers)
    result.update(matches=total, checkedAt=checked, **metadata)
    recent = [(row, seller) for row, seller in offers
              if "indexed" in row and 0 <= checked - row["indexed"] <= 86400]
    if len(recent) < len(offers):
        result["recent"] = _summary(recent)
    return result


def _range_text(text):
    text = re.sub(r"([0-9#]%?)\s*(?:[-~–]| to )\s*(?=[0-9#])", r"\1~", text.casefold())
    # Keep a literal minus in the template, so it cannot match a positive stat.
    return re.sub(r"-(?=[0-9#])", "- ", text)


def _listing_stat(mod, kind, labels):
    stat = _read_stat(mod, kind, labels)
    return stat and stat[:3]


def _read_stat(mod, kind, labels):
    if not isinstance(mod, dict) or mod.get("domain") != kind:
        return None
    key, text = mod.get("hash"), mod.get("description")
    prefix = "stat." + kind + ".stat_"
    if not (isinstance(key, str) and key.startswith(prefix) and len(key) <= 48
            and isinstance(text, str) and 0 < len(text) <= 200 and "#" not in text):
        return None
    number = key[len(prefix):]
    entry = labels.get(number)
    if not (isinstance(entry, list) and len(entry) in (3, 4) and isinstance(entry[2], list)
            and kind in entry[2] and all(isinstance(s, str) for s in entry[:2])):
        return None
    _, english, _, *others = entry
    text = " ".join(items._plain(text).translate(items.NUMBER_FORMS).split())
    if "+-" in text:
        return None
    text = items._number_spacing(text)
    for label in (entry[0], *(others[0] if others else ())):
        if stat := _printed_stat(mod, kind, number, text, label, english):
            return key[5:], *stat
    return None


def _printed_stat(mod, kind, number, text, label, english):
    # Match the whole description, keeping fixed numbers such as '1초마다'.
    # Only ranges have an unambiguous ordering across languages for two rolls.
    template = _range_text(label)
    table = {kind + " " + template: number}
    is_range = "#~#" in template or "#%~#%" in template
    translated = _range_text(english)
    if (label.count("#") == english.count("#") == 1
            or is_range and ("#~#" in translated or "#%~#%" in translated)):
        table[kind + " " + translated] = number
    additive = label in items.ELEMENTS or label in items.ATTRIBUTES or label in items.CHAOS
    matched, _, values = items._roll(text.casefold() if additive else _range_text(text), kind, table)
    pattern = r"-?[0-9]{1,6}" if additive else r"[0-9]{1,6}(?:\.[0-9]{1,3})?"
    if (matched != number or any(not re.fullmatch(pattern, v) for v in values)
            or (is_range and float(values[0]) > float(values[1]))):
        return None
    for value in values:
        label = label.replace("#", value, 1)
    if kind in items.SOURCES:
        label += " (" + items.SOURCES[kind] + ")"
    parts = mod.get("mods")
    if isinstance(parts, list) and len(parts) == 1 and isinstance(parts[0], dict):
        tier = parts[0].get("tier")
        if isinstance(tier, str) and re.fullmatch("[PS][1-9][0-9]?", tier):
            label += " · " + tier
    return label, (template, int(values[0])) if additive else None, values


def _listing_flag(mod, flags, unique):
    kind, key, text = (mod.get(field) if isinstance(mod, dict) else None for field in ("domain", "hash", "description"))
    if not all(isinstance(value, str) and len(value) <= 300 for value in (kind, key, text)):
        return None
    label = " ".join(items._plain(text).split())
    if (not key.startswith(f"stat.{kind}.") or kind not in flags.get(label, {}).get(key[len(kind) + 6:], "").split()
            or unique and "|" not in key):
        return None
    # Two IDs can share one text. Both are listed under the first, like the captured item.
    first = next(ident for ident, kinds in flags[label].items() if kind in kinds.split())
    return f"{kind}.{first}", f"{label} ({items.SOURCES[kind]})" if kind in items.SOURCES else label


def _socket_count(sockets, gem):
    if isinstance(sockets, list) and 1 <= len(sockets) <= 6 and all(
            isinstance(s, dict) and s.get("type") == ("gem" if gem else "rune") for s in sockets):
        return len(sockets)
    return 0


def _shown(item, *names):
    # An absent or unreadable property proves nothing, unlike a displayed zero.
    props = item.get("properties")
    for prop in props[:20] if isinstance(props, list) else ():
        name, values = (prop.get("name"), prop.get("values")) if isinstance(prop, dict) else (None, None)
        if (isinstance(name, str) and len(name) <= 80 and items._plain(name).strip(" :：") in names
                and isinstance(values, list) and len(values) == 1 and isinstance(values[0], list)
                and values[0] and isinstance(values[0][0], str)):
            match = re.fullmatch(r"\s*\+?([0-9]{1,3})(?:\s*\([^()]*\))?\s*", values[0][0].translate(items.NUMBER_FORMS))
            if match:
                yield int(match[1])


def _highest(value, places):
    """The largest number that is printed as value with this many decimals."""
    return Decimal(repr(value)) + Decimal(5).scaleb(-places - 1)


def _below_minimum(item, labels, checks):
    """Whether one readable line with the searched ID shows less than the search asked for.

    The site may add up several sources, so anything less certain is left to its own filter.
    """
    mods = []
    for kind in ("explicit", *items.SOURCES):
        rows = item.get(kind + "Mods") or []
        if not isinstance(rows, list) or len(rows) > 12 or not all(
                isinstance(mod, dict) and isinstance(mod.get("hash"), str) for mod in rows):
            return False
        mods.extend(rows)
    for _, searched, minimum in checks:
        kind, _, number = searched.partition(".stat_")
        # An explicit search may cover other sources too. Any other search covers only its own.
        rows = [mod for mod in mods if mod["hash"].rpartition("stat_")[2] == number
                and (kind == "explicit" or mod.get("domain") == kind or mod["hash"] == "stat." + searched)]
        stat = _read_stat(rows[0], kind, labels) if minimum is not None and len(rows) == 1 else None
        if not stat or len(stat[3]) != 1:
            continue
        label, _, _, *others = labels[number]
        if len({"감소" in text for text in (label, *(others[0] if others else ()))}) > 1:
            continue  # The same ID is printed as both an increase and a reduction.
        # The printed number may be rounded.
        if _highest(float(stat[3][0]), len(stat[3][0].partition(".")[2])) < Decimal(repr(minimum)):
            return True
    return False


def _falls_short(mod, lowers, quality):
    """Whether a displayed number is below the searched minimum even if it was rounded."""
    lower = (lowers or {}).get(mod["id"])
    if lower is None:
        return False
    # The label keeps the decimals as printed, such as 1.20.
    highest = _highest(mod["roll"], len(mod["label"].partition(".")[2].rstrip("%")))
    lower = Decimal(repr(lower))
    if mod["id"] in _SCALED:
        # Unverified: the site may compare these at 20% quality, like its extended totals.
        # Multiply both sides, as a rounded ratio can miss an exact tie.
        return highest * (100 + max(quality, 20)) < lower * (100 + quality)
    return highest < lower


def _match_searched(details, priority, searched, *, variants):
    """Show what the search matched under the ID of the captured option.

    Prefer its own source. Only a search by the explicit ID also returns the others,
    and a line that is another option's exact match stays with that one.
    """
    pairs = []
    for ident in priority:
        source, _, option = ident.partition(".")
        target = searched.get(ident, f"explicit.{option}" if source in ("crafted", "desecrated") else ident)
        other_id = option != target.partition(".")[2]
        if other_id == variants and (variants or not details.get(ident)):
            pairs.append((ident, target))
    matched = set()
    for own in (True, False):
        for ident, target in pairs:
            kind, _, number = target.partition(".")
            kinds = (ident.partition(".")[0],) if own else _AFFIXES if kind == "explicit" else (kind,)
            found = next((key for k in kinds if details.get(key := f"{k}.{number}") and key not in priority), None)
            if found and ident not in matched:
                matched.add(ident)
                replaced = details.get(ident)
                details[ident] = details.pop(found)
                if replaced:
                    details[found] = replaced  # The other ID with this text is still worth showing.


def _details(item, labels, gem_filters=None, min_quality=None, min_ilvl=None, priority=(), flags=None, searched=None,
             lowers=None):
    """Return the readable numbers of a listing by ID.

    None means that a required number is missing or wrong, and False that one is below its minimum in lowers.
    """
    # Use displayed values. Extended totals can assume a different quality,
    # and mod magnitudes describe possible rolls, not the listed item's roll.
    fields = []
    if type(item.get("ilvl")) is int and 1 <= item["ilvl"] <= 100:
        fields.append(f"Item Level: {item['ilvl']}")
    elif min_ilvl is not None and "ilvl" in item:
        return None
    props = item.get("properties")
    complete_damage = isinstance(props, list) and len(props) <= 20
    for prop in props[:20] if isinstance(props, list) else ():
        if not isinstance(prop, dict):
            complete_damage = False
            continue
        name, values = prop.get("name"), prop.get("values")
        if not isinstance(name, str) or len(name) > 80:
            complete_damage = False
            continue
        name = items._plain(name)
        if prop.get("type") in (9, 10, 11) or name.endswith((" 피해", " Damage")):
            if (name not in ("물리 피해", "Physical Damage", "원소 피해", "Elemental Damage",
                             "화염 피해", "Fire Damage", "냉기 피해", "Cold Damage", "번개 피해",
                             "Lightning Damage", "카오스 피해", "Chaos Damage") or
                    not isinstance(values, list) or not 1 <= len(values) <= 3 or
                    not all(isinstance(v, list) and v and isinstance(v[0], str) and len(v[0]) <= 32
                            for v in values)):
                complete_damage = False
                continue
            fields.append(name + ": " + ", ".join(v[0] for v in values))
            continue
        if (":" not in name and "：" not in name
                and isinstance(values, list) and len(values) == 1 and isinstance(values[0], list)
                and values[0] and isinstance(values[0][0], str) and len(values[0][0]) <= 32):
            fields.append(name + ": " + values[0][0])
        elif ((min_ilvl is not None and name.strip() in ("Item Level", "아이템 레벨")) or
              ((min_quality is not None or (gem_filters and gem_filters[1] is not None))
               and name.strip() in ("Quality", "퀄리티"))):
            return None
    gem = gem_filters is not None or item.get("frameType") == 4
    sockets = _socket_count(item.get("sockets"), gem)
    if sockets:
        fields.append(f"{'Support Sockets' if gem else 'Sockets'}: {sockets}")
    # Check the displayed equipment values. Missing or conflicting fields have no roll.
    details = {}
    level = equipment_quality = 0
    for mod in items._properties(fields, gem):
        if mod["id"] == "type.ilvl":
            level = mod["roll"]
        elif mod["id"] == "type.quality":
            equipment_quality = mod["roll"]
        if _falls_short(mod, lowers, equipment_quality):
            return False
        if complete_damage or not mod["id"].endswith("dps"):
            details[mod["id"]] = mod["label"]
    base = item.get("baseType")
    if isinstance(base, str) and base.startswith(("경로석 (", "Waystone (")):
        for mod in items._waystone(fields):
            if _falls_short(mod, lowers, 0):
                return False
            details[mod["id"]] = mod["label"]
    if ((min_ilvl is not None and level < min_ilvl) or
            (min_quality is not None and equipment_quality < min_quality)):
        return None
    if gem:
        for ident, label, key, quality in (("misc.gem_level","젬 레벨","(?:젬 ?)?레벨|(?:Gem )?Level",False),
                                           ("type.quality","퀄리티","퀄리티|Quality",True)):
            expected = gem_filters[1 if quality else 0] if gem_filters else None
            try:
                value = items._gem_number("\n".join(fields), key, quality=quality)
            except ValueError:
                if expected is not None:
                    return None
                continue
            # Unmodified gems may omit zero quality. A level is always positive.
            if expected is not None and (value or 0) != expected:
                return None
            if value is not None:
                details[ident] = f"{label} {value}" + ("%" if quality else "")
    rolls = {}
    incomplete = set()
    for kind in ("explicit", *items.SOURCES):
        mods = item.get(kind + "Mods")
        if mods is not None and (not isinstance(mods, list) or len(mods) > 12):
            incomplete.update(items.ELEMENTS)
            incomplete.update(items.CHAOS)
            incomplete.update(items.ATTRIBUTES)

        def read(mod):
            # Crafted, fractured, desecrated and relic options arrive in the explicit list.
            source = mod.get("domain") if kind == "explicit" and isinstance(mod, dict) else kind
            if stat := _listing_stat(mod, source if source in (*_AFFIXES, "sanctum") else kind, labels):
                return stat
            flag = flags and _listing_flag(mod, flags, item.get("rarity") == "Unique")
            return (*flag, None) if flag else None

        mods = mods[:12] if isinstance(mods, list) else []
        found = [read(mod) for mod in mods]
        unread = [mod for mod, stat in zip(mods, found) if not stat and isinstance(mod, dict)]
        for mod, stat in zip(mods, found):
            if not stat and mod in unread:
                # The site sometimes swaps the IDs of two options. Accept the one ID that fits the text.
                fits = [s for other in unread if other is not mod and (s := read({**mod, "hash": other.get("hash"), "mods": None}))]
                stat = fits[0] if len(fits) == 1 else None
            if not stat:
                tag = mod.get("hash") if isinstance(mod, dict) else None
                entry = labels.get(tag.rsplit("_", 1)[-1]) if isinstance(tag, str) and len(tag) <= 48 else None
                if isinstance(entry, list) and entry and isinstance(entry[0], str):
                    incomplete.add(entry[0])
                continue
            ident, label, additive = stat
            details[ident] = label if details.get(ident, label) == label else None
            if additive:
                template, value = additive
                if rolls.setdefault((ident, template), value) != value:
                    incomplete.add(template)
    searched = searched or {}
    _match_searched(details, priority, searched, variants=True)
    # Match the captured item's ID when a listing carries another ID with the same text.
    for key, (first, *others) in items.stat_variants().items() if details else ():
        prefix = key.partition(" ")[0] + ".stat_"
        for other in others:
            if prefix + other in details and prefix + first not in details:
                details[prefix + first] = details.pop(prefix + other)
    _match_searched(details, priority, searched, variants=False)
    totals = {}
    for weights, slug, title, suffix in (
        (items.ELEMENTS, "elemental_resistance", "총 원소 저항", "%"),
        (items.CHAOS, "chaos_resistance", "총 카오스 저항", "%"),
        (items.ATTRIBUTES, "attributes", "총 능력치", ""),
    ):
        values = [(weights[k], v) for (_, k), v in rolls.items() if k in weights]
        if values and incomplete.isdisjoint(weights):
            total = sum(w * v for w, v in values)
            totals["pseudo.pseudo_total_" + slug] = f"{title} {total:+d}{suffix} (확인분)"
    details.update(totals)
    order = dict.fromkeys((*priority, *totals, *details)) if len(details) > 16 else details
    return dict(islice(((k, details[k]) for k in order if details.get(k)), 16))


def _flagged(item, flag):
    # The filter is called "mirrored", but a mirrored listing says "duplicated".
    return item.get(flag) is True or flag == "mirrored" and item.get("duplicated") is True


def _offers(entries, pending, expected_leagues, stack_type=None, gear=None, expected_currency=None, priority=(),
            checks=(), min_area=None):
    min_ilvl = min_revives = longer = None
    searched = {ident: target for ident, target, _ in checks}
    lowers = {ident: minimum for ident, _, minimum in checks if ident in _DISPLAYED}
    if gear:
        base, rarity, name, corrupted, twice, gem_filters, counts, required_flags, min_quality = gear
        min_ilvl = dict(counts).get("type.ilvl")
        min_revives = dict(counts).get("map.map_revives")
        counts = tuple(count for count in counts if count[0] != "map.map_revives")
        require_item = required_flags or name or corrupted or counts or min_quality is not None or gem_filters
    by_listing = {}
    labels = flags = None
    error = ident = None

    def reject(message):
        nonlocal error
        error = message
        if ident is not None:
            by_listing[ident] = None  # Another copy of this listing cannot be trusted either.

    if len(entries) > 10:
        raise ValueError(_BAD)  # Cutting a longer reply could hide a conflicting copy.
    for position, entry in enumerate(entries):
        if entry is None:  # Sold or removed between search and fetch.
            continue
        ident = entry.get("id") if isinstance(entry, dict) else None
        if not isinstance(entry, dict) or ident is not None and (not isinstance(ident, str) or ident not in pending):
            error = _BAD
            continue
        if not isinstance(entry.get("listing"), dict):
            reject(_BAD)
            continue
        # Some responses omit item metadata. Reject explicit cross-league rows.
        item = entry.get("item")
        if gear and ("item" in entry or require_item) and not isinstance(item, dict):
            reject(_BAD)
            continue
        if gear and isinstance(item, dict):
            if gem_filters and "frameType" in item and item["frameType"] != 4:
                reject("가공 젬이 아닌 매물을 제외했습니다.")
                continue
            if any(not _flagged(item, flag) for flag in required_flags):
                reject("매물의 복제 또는 축성 상태가 검색 조건과 일치하지 않습니다.")
                continue
            if any(_socket_count(item.get("sockets"), key == "misc.gem_sockets") < lower
                   for key, lower in counts if key != "type.ilvl"):
                reject("매물의 홈 개수가 선택한 조건과 다릅니다.")
                continue
            actual = item.get("corrupted", False)
            double = item.get("doubleCorrupted", False)
            if (rarity in ("Magic", "Rare", "Unique") and item.get("identified", True) is not True):
                reject("미감정 매물을 제외했습니다. 감정된 매물을 다시 조회해 주세요.")
                continue
            if min_revives is not None and any(n < min_revives for n in _shown(
                    item, "부활 횟수", "부활 가능 횟수", "Revives Available")):
                reject("부활 횟수가 선택한 조건보다 적은 매물을 제외했습니다.")
                continue
            if rarity is None and item.get("rarity") in ("Magic", "Rare", "Unique"):
                reject("젬이 아닌 매물을 제외했습니다.")
                continue
            # Magic type lines can include affixes around the base name.
            fallback = item.get("typeLine", base)
            if (rarity == "Magic" and "baseType" not in item and isinstance(fallback, str)
                    and fallback != base and f" {base} " in f" {fallback} "):
                if longer is None:
                    longer = items.longer_bases(base)
                # "Runeforged Warden Bow" is another base, not an affix on "Warden Bow".
                if not any(f" {other} " in f" {fallback} " for other in longer):
                    fallback = base
            # The frame can be given as a number, a name or both.
            frame, frame_name = item.get("frameType"), item.get("frameTypeId")
            named = frame_name.removeprefix("Runic") if isinstance(frame_name, str) else None
            if (item.get("baseType", fallback) != base or
                    (rarity and item.get("rarity", rarity) != rarity) or
                    (rarity and "frameType" in item and
                     (type(frame) is not int or frame not in _FRAMES[rarity])
                     and (frame_name != "Runic" + rarity or frame in _KNOWN_FRAMES)) or
                    (rarity and named in _FRAMES and named != rarity) or
                    (name and (item.get("name") != name or item.get("baseType", item.get("typeLine")) != base)) or
                    type(actual) is not bool or type(double) is not bool or (double and not actual) or
                    (corrupted is not None and (actual != corrupted or double != twice))):
                reject("매물의 종류, 등급 또는 타락 상태가 검색 조건과 일치하지 않습니다.")
                continue
        if stack_type is not None:
            if (not isinstance(item, dict) or item.get("baseType", item.get("typeLine")) != stack_type
                    or "league" not in item or ident is None):
                reject("매물의 아이템 종류나 리그를 확인할 수 없습니다.")
                continue
            if min_area is not None and any(n < min_area for n in _shown(item, "지역 레벨", "Area Level")):
                reject("지역 레벨이 더 낮은 매물을 제외했습니다.")
                continue
            stock = item.get("stackSize")
            if stock is not None and (type(stock) is not int or not 1 <= stock <= 1_000_000):
                reject(_BAD)
                continue
        if isinstance(item, dict) and "league" in item:
            if not isinstance(item["league"], str) or item["league"] not in expected_leagues:
                reject("선택한 리그와 매물의 리그가 일치하지 않습니다. 리그 설정을 확인해 주세요.")
                continue
        price = entry["listing"].get("price")
        if price is None:
            continue
        if not isinstance(price, dict):
            reject(_BAD)
            continue
        unit, amount = price.get("currency"), price.get("amount")
        if (type(amount) not in (int, float) or not 0 < amount <= 2**53 - 1
                or not isinstance(unit, str) or not re.fullmatch("[a-z0-9_-]{1,64}", unit)):
            reject(_BAD)
            continue
        if expected_currency and unit not in _CURRENCY_GROUPS.get(expected_currency, (expected_currency,)):
            reject("선택한 화폐와 매물 가격의 화폐가 다릅니다.")
            continue
        currency = _UNITS.get(unit, unit)
        row = dict(currency=currency, amount=amount)
        fee = entry["listing"].get("fee")
        if type(fee) is int and 0 <= fee <= 2**53 - 1:
            row["fee"] = fee
        if price.get("type") in ("~b/o", "~price"):
            row["priceType"] = price["type"]
        if stack_type is not None:
            # Stack size is stock, not a denominator for the site's asking price.
            if stock is not None:
                row["stock"] = stock
        elif isinstance(item, dict):
            for flag in ("mirrored", "sanctified"):
                if _flagged(item, flag):
                    row[flag] = True
            if gear and corrupted is None and ("baseType" in item or "typeLine" in item or "corrupted" in item):
                row["corrupted"] = item.get("corrupted") is True
                if item.get("doubleCorrupted") is True:
                    row["twiceCorrupted"] = True
            if labels is None and any(item.get(kind + "Mods") for kind in ("explicit", *items.SOURCES)):
                try:
                    labels = items.catalog("listing_stats.json")
                    flags = items.catalog("stat_flags.json")
                    if not isinstance(labels, dict) or not isinstance(flags, dict):
                        labels = flags = {}
                except (ValueError, OSError):
                    labels = flags = {}  # A missing optional comparison must not discard valid prices.
            if checks and _below_minimum(item, labels or {}, checks):
                reject("선택한 옵션의 수치가 검색 기준보다 낮은 매물을 제외했습니다.")
                continue
            details = _details(item, labels or {}, gem_filters if gear else None, min_quality if gear else None,
                               min_ilvl, priority, flags, searched, lowers)
            if details is False:
                reject("선택한 수치가 검색 기준보다 낮은 매물을 제외했습니다.")
                continue
            if details is None:
                reject("매물의 레벨 또는 퀄리티가 검색 조건과 일치하는지 확인할 수 없습니다.")
                continue
            if details:
                row["details"] = details
        # Keep the original timestamp, not an age that goes stale in the price cache.
        indexed = entry["listing"].get("indexed")
        if isinstance(indexed, str) and re.fullmatch(
                r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:[0-5]\d)", indexed):
            try:
                stamp = datetime.fromisoformat(indexed.replace("Z", "+00:00")).timestamp()
                if stamp > 0:
                    row["indexed"] = stamp
            except (ValueError, OverflowError, OSError):
                pass
        account = entry["listing"].get("account")
        seller = account.get("name") if isinstance(account, dict) else None
        if not isinstance(seller, str) or not 0 < len(seller) <= 128 or not seller.isprintable() or not seller.strip():
            seller = None
        else:
            seller = normalize("NFC", seller.strip().casefold())
        # Keep anonymous rows separate. For a repeated ID, retain only fields
        # that agree across copies and never choose a price by response order.
        slot = ident if ident is not None else position
        if slot in by_listing:
            previous = by_listing[slot]
            if previous is None:
                continue
            old, owner = previous
            if old["amount"] != amount or old["currency"] != currency:
                by_listing[slot] = None
                continue
            for field in ("indexed", "details", "stock", "corrupted", "twiceCorrupted", "priceType", "mirrored", "sanctified", "fee"):
                if old.get(field) != row.get(field):
                    row.pop(field, None)
            if owner != seller:
                seller = None
        by_listing[slot] = (row, seller)

    # The fetch response may arrive out of the official price-sorted search order.
    offers = [by_listing[key] for key in pending if by_listing.get(key) is not None]
    offers.extend(offer for key, offer in by_listing.items() if isinstance(key, int) and offer is not None)
    if not offers:
        if error:
            raise ValueError(error)
        if by_listing:
            raise ValueError("같은 매물의 가격이 서로 달라 시세를 계산할 수 없습니다.")
    return offers


def _median(amounts, key="median"):
    # Average the printed decimals, so 0.1 and 0.2 give 0.15 and not 0.15000000000000002.
    with localcontext() as context:
        context.prec = 50
        exact = median(Decimal(repr(amount)) for amount in amounts)
        number = float(exact)
        if Decimal(repr(number)) == exact:
            return {key: number}
        # A float cannot hold every half step, so also send the digits to display.
        return {key: number, key + "Text": format(exact.normalize(), ",f")}


def _summary(offers):
    # Recompute after filtering so an older duplicate cannot hide a recent offer.
    groups, rows = {}, []
    seen_offers = set()
    for row, seller in offers:
        rows.append(row)
        currency, amount = row["currency"], row["amount"]
        amounts, distinct, sellers = groups.setdefault(currency, ([], [], Counter()))
        amounts.append(amount)
        if seller is not None:
            sellers[seller] += 1
            offer = (seller, currency, amount)
            if offer in seen_offers:
                continue
            seen_offers.add(offer)
        distinct.append(amount)

    summaries = []
    for currency, (amounts, distinct, sellers) in groups.items():
        group = dict(currency=currency, count=len(amounts), low=min(amounts), **_median(amounts))
        top_count = max(sellers.values(), default=0)
        if len(amounts) >= 2 and sum(sellers.values()) == len(amounts):
            group["sellerCount"] = len(sellers)
        if len(amounts) >= 3 and top_count * 2 > len(amounts):
            group["singleSellerCount"] = top_count
        if len(distinct) < len(amounts):
            group.update(distinctCount=len(distinct), **_median(distinct, "distinctMedian"))
        summaries.append(group)
    return dict(rows=rows, groups=summaries)


def price(item, league, selected, market, minimums=None, *, estimate=False, broader=False, options=None):
    if "uniqueChoices" in item:
        # Resolve only an index into this capture's verified names, never client-supplied text.
        options = options.copy() if isinstance(options, dict) else {}
        index = options.pop("uniqueIndex", None)
        if type(index) is not int or not 0 <= index < len(item["uniqueChoices"]):
            raise ValueError("조회할 고유 아이템 후보를 선택해 주세요.")
        item = {**item, **item["uniqueChoices"][index]}
    filters = _trade_filters(options)
    if estimate and filters:
        raise ValueError("거래소 검색 조건은 공식 매물에만 적용됩니다.")
    if type(broader) is not bool or type(estimate) is not bool or (broader and (estimate or item.get("uncut"))):
        raise ValueError("조회 조건을 다시 선택해 주세요.")
    if not isinstance(market, str) or market not in _HOSTS:
        raise ValueError("거래소를 다시 선택해 주세요.")
    if (not isinstance(selected, list) or len(selected) > len(item["mods"]) or
            any(type(i) is not int or not 0 <= i < len(item["mods"]) for i in selected) or
            len(set(selected)) != len(selected)):
        raise ValueError("옵션을 다시 선택해 주세요.")
    if minimums is not None:
        if not isinstance(minimums, list) or len(minimums) != len(item["mods"]):
            raise ValueError("검색 수치를 다시 설정해 주세요.")
        for mod, value in zip(item["mods"], minimums):
            if (type(value) not in (int, float) or not 0 < value <= mod["roll"] or
                    ((mod["id"] in _COUNTS or mod.get("flag")) and type(value) is not int)):
                raise ValueError("검색 수치를 다시 설정해 주세요.")
    if not economy.valid_name(league):
        raise ValueError("Decky에서 리그 목록을 불러온 뒤 현재 거래 가능한 리그를 선택해 주세요.")
    if estimate:
        if item["rarity"] != "Currency":
            raise ValueError("화폐와 룬만 환산할 수 있습니다.")
        result = economy.quote(item["label"], league, item["stack"], item.get("maxStack"))
        if not result:
            raise ValueError("이 아이템은 poe.ninja 환산을 지원하지 않습니다.")
        return {"exchange": result}
    stack_type = None
    gear = None
    checks = ()
    if item["rarity"] == "Currency":
        resolved = economy._resolve(item["label"], korean=market == "kakao")
        if not resolved:
            raise ValueError("거래소에서 검색할 아이템 이름을 확인하지 못했습니다.")
        stack_type = resolved[1]
        q = {"status": {"option": "any" if broader else "available"}, "type": stack_type}
        groups = {"trade_filters": filters}
        if "areaLevel" in item:
            groups["misc_filters"] = {"area_level": {"min": item["areaLevel"]}}
        if any(groups.values()):
            q["filters"] = {name: {"filters": group} for name, group in groups.items() if group}
        body = json.dumps({"query": q, "sort": {"price": "asc"}})
    else:
        # Sort the indices by stat ID, keeping each minimum tied to its original slot.
        ordered = sorted(selected, key=lambda i: item["mods"][i]["id"])
        body = query(item, ordered, market, minimums, broader=broader, trade_filters=filters)
        rarity = item["rarity"]
        searched = _searched_ids(item, ordered)
        # The captured ID, the searched ID and a minimum that one printed number can contradict.
        checks = tuple((mod["id"], searched[i],
                        None if mod.get("variants") or mod.get("flag") or mod.get("manual")
                        else minimums[i] if minimums is not None else mod["minimum"])
                       for i in ordered if ".stat_" in (mod := item["mods"][i])["id"] or mod["id"] in _DISPLAYED)
        counts = tuple((item["mods"][i]["id"], minimums[i] if minimums is not None else item["mods"][i]["minimum"])
                       for i in ordered if item["mods"][i]["id"] in _COUNTS)
        gear = (item["baseLabel" if market == "kakao" else "base"], None if rarity == "Gem" else rarity,
                item["label" if market == "kakao" else "name"] if rarity == "Unique" else None,
                None if broader else item["corrupted"], False if broader else item.get("twiceCorrupted", False),
                (item["level"], item["quality"]) if rarity == "Gem" and not item["uncut"] else None,
                counts, tuple(flag for flag in ("mirrored","sanctified") if item.get(flag)),
                next((minimums[i] if minimums is not None else item["mods"][i]["minimum"]
                      for i in ordered if item["mods"][i]["id"] == "type.quality"), None))
    return _listings(market, league, body, stack_type, gear,
                       filters.get("price", {}).get("option"), "collapse" in filters,
                       filters.get("fee", {}).get("max"), filters.get("indexed", {}).get("option"),
                       tuple(item["mods"][i]["id"] for i in ordered) if gear else (), checks, item.get("areaLevel"))
