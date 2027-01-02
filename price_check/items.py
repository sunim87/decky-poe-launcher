"""Korean POE2 item parsing and thresholds. See README for source attribution."""
from collections import namedtuple
from functools import lru_cache
import json
from itertools import combinations
from pathlib import Path
import re
from unicodedata import normalize

RARITY = {"일반": "Normal", "마법": "Magic", "희귀": "Rare", "고유": "Unique",
          "젬": "Gem", "화폐": "Currency"}
# Match the class header exactly. Quarterstaves and staves have different crafting tiers.
_LEVEL_CAPS = dict.fromkeys((
    "갑옷", "투구", "장갑", "장화", "방패", "거대 방패", "타지", "버클러", "문양 방패", "집중구",
    "반지", "목걸이", "허리띠", "화살통", "셉터", "활", "쇠뇌", "석궁", "육척봉", "창", "도리깨",
    "한손 철퇴", "양손 철퇴", "한손 검", "양손 검", "한손 도끼", "양손 도끼", "클로", "단검", "부적", "덫",
    "Body Armours", "Helmets", "Gloves", "Boots", "Shields", "Tower Shields", "Targes", "Bucklers",
    "Crest Shields", "Foci", "Rings", "Amulets", "Belts", "Quivers", "Sceptres", "Bows", "Crossbows",
    "Quarterstaves", "Spears", "Flails", "One Hand Maces", "Two Hand Maces", "One Hand Swords",
    "Two Hand Swords", "One Hand Axes", "Two Hand Axes", "Claws", "Daggers", "Talismans", "Traps",
), 82)
_LEVEL_CAPS.update(dict.fromkeys(("마법봉", "지팡이", "Wands", "Staves"), 80))
_ARMOUR = {"갑옷", "투구", "장갑", "장화", "방패", "거대 방패", "타지", "버클러", "문양 방패", "집중구",
           "Body Armours", "Helmets", "Gloves", "Boots", "Shields", "Tower Shields", "Targes", "Bucklers",
           "Crest Shields", "Foci"}
_WORN = _ARMOUR | {"반지", "목걸이", "허리띠", "화살통", "주얼", "Rings", "Amulets", "Belts", "Quivers", "Jewels"}
_WEAPONS = {*_LEVEL_CAPS, "마법봉", "지팡이", "Wands", "Staves"} - _WORN - {"덫", "Traps"}
# Options that change the item's own numbers have a separate trade ID, printed with the same text.
_LOCAL = {**dict.fromkeys(("210067635", "691932474", "2375316951", "669069897", "55876295"), _WEAPONS),
          **dict.fromkeys(("3484657501", "1062208444", "4052037485", "53045048", "124859000", "2481353198"), _ARMOUR)}
# One Korean trade type can correspond to several English bases.
_KAKAO_BASES = ("방벽 거대 방패", "룬벼림 방벽 거대 방패", "재껍질 부적", "팽팽한 석궁")
_KAKAO_GEM = "고정"  # Two gems share this name.
KINDS = {"고정": "implicit", "고정 속성 부여": "implicit", "분열": "fractured", "분열된": "fractured",
         "룬": "rune", "증강물": "rune", "향상": "enchant", "인챈트": "enchant",
         "훼손된": "desecrated", "제작된": "crafted"}
SOURCES = {kind: label for label, kind in reversed(KINDS.items())}
NUMBER_FORMS = str.maketrans("−－＋％～（）／，．０１２３４５６７８９", "--+%~()/,.0123456789")
# In the catalog, a hyphen directly after % separates the ends of a range.
NUMBER = re.compile(r"(?<!%)-?\d+(?:\.\d+)?")
_BOUND = r"[+-]?\d+(?:\.\d+)?"
# Percent bounds must occur as a pair beside an actual percentage roll.
_ROLL_RANGE = re.compile(
    rf"(?:(?<=\d)|(?<=\d%))\s*\(\s*({_BOUND})\s*[-~–]\s*({_BOUND})\s*\)"
    rf"|(?<=\d%)\s*\(\s*({_BOUND})%\s*[-~–]\s*({_BOUND})%\s*\)")
ELEMENTS = {"화염 저항 #%": 1, "냉기 저항 #%": 1, "번개 저항 #%": 1, "모든 원소 저항 #%": 3,
            "화염 및 냉기 저항 #%": 2, "화염 및 번개 저항 #%": 2, "냉기 및 번개 저항 #%": 2,
            "화염 및 카오스 저항 #%": 1, "냉기 및 카오스 저항 #%": 1, "번개 및 카오스 저항 #%": 1}
CHAOS = {"카오스 저항 #%": 1, **{k: 1 for k in ELEMENTS if "카오스" in k}}
ATTRIBUTES = {"힘 #": 1, "민첩 #": 1, "지능 #": 1, "모든 능력치 #": 3,
              "힘 및 민첩 #": 2, "힘 및 지능 #": 2, "민첩 및 지능 #": 2}
# These rolls already show up in the item's own totals. Offer them, but leave them off at first.
_DEFENCES = ("방어도", "회피", "에너지 보호막", "막기 확률", "최대 룬 수호")
UNKNOWN = "이 아이템의 한글 이름을 확인하지 못했습니다. 감정된 장비나 화폐를 선택해 주세요."


def _plain(text):
    return re.sub(r"\[(?:[^\[\]|]*\|)?([^\[\]|]+)\]", r"\1", text)


def _stack(rows):
    number = r"[0-9]{1,10}|[0-9]{1,3}(?:[ ,][0-9]{3}){1,2}"
    counts = set()
    for row in rows:
        match = re.fullmatch(fr" *[:：] *\+?({number})(?: */ *({number}))?", row.translate(NUMBER_FORMS))
        if not match:
            return None
        count, capacity = [int(re.sub(r"[\s,]", "", n)) if n else None for n in match.groups()]
        # A stash tab can hold more than one full stack, such as 61/5.
        if capacity is not None and not 1 <= capacity <= 1_000_000:
            return None
        counts.add((count, capacity))
    return counts.pop() if len(counts) == 1 else None


def _gem_number(raw, label, *, quality=False, fallback=None):
    suffix = r"%?" if quality else r"(?:\s*/\s*([1-9][0-9]{0,2}))?"
    rows = re.findall(fr"(?m)^[ \t]*(?:{label})[ \t]*[:：](.*)$", raw)
    if not rows:
        return fallback
    values = set()
    for row in rows:
        row = row.translate(NUMBER_FORMS)
        match = re.fullmatch(fr"\s*\+?([0-9]{{1,3}})\s*{suffix}(?:\s*\([^()\n]+\))*\s*", row)
        # Equipment quality and item level are read within the same 100.
        if (not match or max(int(n) for n in match.groups() if n) > 100
                or (not quality and int(match[1]) == 0)):
            field = "퀄리티" if quality else "레벨"
            raise ValueError(f"젬 {field} 수치를 읽을 수 없습니다. 아이템을 다시 복사해 주세요.")
        values.add(int(match[1]))
    if len(values) > 1:
        raise ValueError("같은 항목에 서로 다른 수치가 있습니다. 아이템을 다시 복사해 주세요.")
    return values.pop()


def _roll(line, kind, table):
    # A literal such as '1초마다' is not part of the numeric roll.
    tokens = re.split("(" + NUMBER.pattern + ")", line)
    slots = range(1, len(tokens), 2)
    if len(slots) <= 4:
        for count in (1, 2):
            for positions in combinations(slots, count):
                key = "".join("#" if i in positions else t for i, t in enumerate(tokens))
                number = table.get(kind + " " + key)
                if not number and "+#" in key:
                    key = key.replace("+#", "#")
                    number = table.get(kind + " " + key)
                # Percentage ranges use both separators in the Korean catalogue.
                if not number and "%~#%" in key:
                    number = table.get(kind + " " + key.replace("%~#%", "%-#%"))
                # A minus printed by the trade template belongs to the label, not the roll.
                if not number and len(slots) == 1 and tokens[1].startswith("-") and not tokens[0].endswith(("+", "-")):
                    signed = key.replace("#", "-#")
                    number = table.get(kind + " " + signed)
                    if number:
                        return number, signed, [tokens[1][1:]]
                # A total is still possible when the individual trade ID is absent or ambiguous.
                if number or (key == "모든 능력치 #" and kind in ("explicit", "fractured", "rune")):
                    return number, key, [tokens[i] for i in positions]
    return None, None, []


def _mod(ident, label, roll, decimals=0):
    if decimals == 3:
        return dict(id=ident, label=label, minimum=min(roll, max(.001, round(roll * .8, 3))), roll=roll, step=.001)
    if decimals:
        step = .01 if decimals > 1 or roll < 1 else .1
        return dict(id=ident, label=label, minimum=min(roll, max(.01, round(roll * .8, 2))), roll=roll, step=step)
    minimum = max(1, int(roll * .8)) if roll == int(roll) else min(roll, round(roll * .8, 2))
    return dict(id=ident, label=label, minimum=minimum, roll=roll)


_REQUIRED = re.compile("요구 ?사항|Requires|Requirements")
_Stat = namedtuple("_Stat", "kind number key label values decimals span")


def _roll_span(annotations, values, key):
    if len(annotations) != len(values):
        return None
    parts = []
    start = 0
    for match, value, prefix in zip(annotations, values, key.split("#")):
        # A range on a fixed number such as '1초마다' cannot describe the next roll.
        if len(NUMBER.findall(match.string, start, match.start())) != len(NUMBER.findall(prefix)) + 1:
            return None
        start = match.end()
        lo, hi, lo_pct, hi_pct = match.groups()
        low, high = float(lo or lo_pct), float(hi or hi_pct)
        # Literal -# reductions are positive search magnitudes but can show signed bounds.
        if prefix.endswith("-") and low < 0:
            value = -value
        if not -1_000_000 <= low <= value <= high <= 1_000_000:
            return None
        parts.append(f"{low:.9g}–{high:.9g}" if low != high else f"{low:.9g}")
    return " / ".join(parts) if any("–" in part for part in parts) else None


def _number_spacing(text):
    text = re.sub(r"(?<=[+-]) +(?=\d)|(?<=[\d)]) +(?=%)", "", text)
    return re.sub(r"(?<=\d)[ ,](?=\d{3}(?!\d))", "", text)


def _source(tag):
    tag = tag.strip().casefold()
    return KINDS.get(tag, tag)


def _stat_rows(lines, table, unread, default="explicit", rest=None, lost=None):
    def miss(label, kind, damaged=True):
        shown = f"{label} ({SOURCES[kind]})" if kind in SOURCES else label
        unread.append(shown)
        if damaged and lost is not None:
            # A known option with a damaged number also leaves the totals incomplete.
            key = _roll(re.sub(r"\s*\([^()]*\)?", "", label), kind, table)[1]
            if key:
                lost[shown] = key

    pending = default
    for label in lines:
        if not label:
            continue
        kind, pending = pending, default
        if label.startswith("{"):
            # An advanced header describes the next line only. A suffix on that line wins.
            if not label.endswith("}"):
                continue
            source = _source(label[1:-1].strip().partition(" ")[0])
            if source in SOURCES:
                pending = source
            continue
        if len(label) > 140 or "#" in label:
            continue
        label = label.translate(NUMBER_FORMS)
        if "+-" in label:
            continue
        label = label.removesuffix(" — 변경이 불가능한 값")
        label = _number_spacing(label)
        # Keep the actual roll and remove only a paired numeric range beside it.
        annotations = list(_ROLL_RANGE.finditer(label)) if "(" in label else []
        if annotations:
            label = _ROLL_RANGE.sub("", label)
        tag = re.search(r"\s*\(([^()]+)\)$", label)
        if tag:
            kind = _source(tag[1])
            if kind not in (default, "explicit") and kind not in SOURCES:
                # Neither a source nor a readable range, such as "(5-?)".
                if tag.start() and ":" not in label and NUMBER.search(label[:tag.start()]) and not _REQUIRED.match(label):
                    miss(label, default, damaged=re.search(r"[\d?]", tag[1]))
                continue
            label = label[:tag.start()]
        # The Korean catalogue uses "~" for added damage. A hyphen between
        # its two endpoints is a separator, unlike a sign on a stat penalty.
        label = re.sub(r"(\d%?)\s*[-~–]\s*(?=\d)", r"\1~", label)
        number, key, tokens = _roll(label, kind, table)
        values = tuple(float(s) for s in tokens)
        if not values and rest is not None:
            rest.append((kind, label))
        if (not values and ":" not in label and not label.startswith("(") and NUMBER.search(label)
                and not _REQUIRED.match(label)):
            miss(label, kind)
        if not values:
            continue
        decimals = max(len(t.partition(".")[2]) for t in tokens)
        if (max(map(abs, values)) > 1_000_000 or decimals > 3
                or ("#~#" in key or "#%~#%" in key) and values[0] > values[1]):
            miss(label, kind)
            continue
        yield _Stat(kind, number, key, label, values, decimals, _roll_span(annotations, values, key))


def _join_lines(lines, table, default):
    """Put an option that the game prints over two or three lines back on one."""
    result = []
    while lines:
        for size in (3, 2):
            parts = lines[:size]
            if len(parts) < size or not all(parts) or any(re.match(r"\{|-{5}", part) for part in parts):
                continue
            tags = [re.search(r"\s*\(([^()\d]+)\)$", part) for part in parts]
            # The source ends an option, so parts that name one must all agree with the last.
            if any(tag and (not tags[-1] or _source(tag[1]) != _source(tags[-1][1])) for tag in tags):
                continue
            text = " ".join(p[:t.start()] if t else p for p, t in zip(parts, tags)) + (tags[-1][0] if tags[-1] else "")
            if next(_stat_rows([text], table, [], default), None):
                result.append(text)
                lines = lines[size:]
                break
        else:
            result.append(lines[0])
            lines = lines[1:]
    return result


def _local_ids(ids, kind, item_class):
    """Keep the one ID that a rolled option can have on this class of item."""
    local = next((i for i in ids if i in _LOCAL), None)
    if local is None or len(ids) != 2 or kind in ("implicit", "enchant", "rune") or item_class not in _WORN | _WEAPONS:
        return ids
    return [i for i in ids if (i == local) == (item_class in _LOCAL[local])]


def _mods(lines, table, unread, known, default="explicit", item_class=""):
    # Resolve duplicates before selecting initial filters or computing totals.
    rows = {}
    lost = {}
    invalid_totals = set()
    for row in _stat_rows(_join_lines(lines, table, default), table, unread, default, lost=lost):
        identity = (row.kind, row.number or row.key)
        if identity in rows:
            previous = rows[identity]
            if previous is None:
                continue
            if previous.values != row.values:
                invalid_totals.add(row.key)
                rows[identity] = None
                # Neither value can be trusted, so name both instead of silently omitting them.
                suffix = f" ({SOURCES[row.kind]})" if row.kind in SOURCES else ""
                unread.extend((previous.label + suffix, row.label + suffix))
                continue
            if row.decimals <= previous.decimals:
                row, previous = previous, row
            if row.span != previous.span:
                row = row._replace(span=None)
        rows[identity] = row
    known.update(lost)
    invalid_totals.update(lost.values())

    resistance = chaos = attributes = count = 0
    for row in rows.values():
        if row is None:
            continue
        kind, number, key, label, values, decimals, span = row
        roll = round(sum(values) / len(values), 4)
        resistance += ELEMENTS.get(key, 0) * roll
        chaos += CHAOS.get(key, 0) * roll
        attributes += ATTRIBUTES.get(key, 0) * roll
        if not number or min(values) <= 0:
            continue
        if kind in SOURCES:
            label += f" ({SOURCES[kind]})"
        if count >= 12:
            unread.append(label)
            known.add(label)
            continue
        ident, *variants = (f"{kind}.stat_{n.replace('~', '|')}" for n in number.split("|"))
        reduced = number.startswith("-")
        mod = _mod(ident.replace("-", ""), label, roll, decimals)
        if reduced:
            # The trade site stores "20% reduced" as -20 of the increased option.
            mod["reduced"] = True
        exact = _local_ids(number.split("|"), kind, item_class)
        # The explicit ID also finds desecrated and crafted options, which are worth the same.
        shared = kind in ("desecrated", "crafted") and table.get("explicit " + key) == number
        if shared and len(exact) == 1 and not reduced:
            mod["tradeId"] = f"explicit.stat_{exact[0].replace('~', '|')}"
        elif variants:
            # Local and global stats share one text. A base can only roll one of them.
            if len(exact) == 1:
                # Listings and the interface keep using the first ID as the name.
                mod["tradeId"] = f"{kind}.stat_{exact[0]}"
            else:
                mod["variants"] = variants
        if span:
            mod["range"] = span
        if len(values) > 1 and "#~#" not in key and "#%~#%" not in key:
            mod["manual"] = True
            mod["label"] += " (평균 기준)"
        if mod["minimum"]:
            yield mod
            count += 1
    if resistance >= 1 and invalid_totals.isdisjoint(ELEMENTS):
        yield _mod("pseudo.pseudo_total_elemental_resistance", f"총 원소 저항 +{resistance:g}%", resistance)
    if attributes >= 1 and invalid_totals.isdisjoint(ATTRIBUTES):
        yield _mod("pseudo.pseudo_total_attributes", f"총 능력치 +{attributes:g}", attributes)
    if chaos >= 1 and invalid_totals.isdisjoint(CHAOS):
        yield _mod("pseudo.pseudo_total_chaos_resistance", f"총 카오스 저항 +{chaos:g}%", chaos)


def _flags(lines, mods, unread, known, default, fixed):
    """Options that an item either has or not, such as an amulet's notable passive."""
    rest = []
    for _ in _stat_rows(lines, {}, [], default, rest):
        pass
    table = catalog("stat_flags.json")
    position = 0
    found = set()
    while position < len(rest):
        for size in (3, 2, 1):
            part = rest[position:position + size]
            label = " ".join(text for _, text in part)
            kind = part[-1][0]
            idents = [i for i, kinds in table.get(label, {}).items() if kind in kinds.split()]
            if any(source not in (default, kind) for source, _ in part):
                idents = []
            if len(part) == size and idents:
                break
        else:
            position += 1
            continue
        position += size
        # A fixed "250%" has its own ID. Searching it as a roll of 250 finds nothing.
        mods[:] = [m for m in mods if m["label"].partition(" (")[0] != label]
        if any(fixed(kind, i) for i in idents):
            continue
        shown = f"{label} ({SOURCES[kind]})" if kind in SOURCES else label
        for text in {shown, label, *(f"{t} ({SOURCES[k]})" if k in SOURCES else t for k, t in part)}:
            while text in unread:
                unread.remove(text)
        ident, *variants = (f"{kind}.{i}" for i in idents)
        if ident in found:
            continue  # A repeated line is the same yes-or-no condition.
        found.add(ident)
        if len(found) > 8:
            unread.append(shown)
            known.add(shown)
            continue
        mod = dict(id=ident, label=shown, minimum=1, roll=1, flag=True)
        if variants:
            mod["variants"] = variants
        yield mod


def _damage(value):
    if value is None:
        return 0
    # A comma may group thousands or separate complete damage ranges.
    number = r"(\d{1,2}[\s,]\d{3}|\d{1,5})"
    span = re.compile(fr"{number}\s*(?:[-~–]|to)\s*{number}(?:\s*\([^()]*\))?\s*(?:,\s*(?=\d)|$)")
    total = 0
    while True:
        match = span.match(value)
        if not match:
            return None
        low, high = (int(re.sub(r"[\s,]", "", n)) for n in match.groups())
        if low > high:
            return None
        total += (low + high) / 2
        if match.end() == len(value):
            return total
        value = value[match.end():]


def _property_lines(lines):
    """Leave out requirements and everything after the item level except sockets."""
    required = ended = False
    for line in lines:
        key = line.replace("：", ":").partition(":")[0].strip()
        if re.match("-{5}", line):
            required = False
        elif _REQUIRED.match(line):
            required = True
        elif key in ("아이템 레벨", "Item Level", "홈", "Sockets", "보조 홈", "Support Sockets"):
            required = False
            ended = ended or key in ("아이템 레벨", "Item Level")
            yield line
        elif not required and not ended:
            yield line


def _properties(lines, gem, level_cap=100):
    fields = {}
    for line in lines:
        key, sep, value = line.replace("：", ":").partition(":")
        if sep:
            key, value = key.strip(), value.strip().translate(NUMBER_FORMS)
            fields[key] = value if len(line) <= 140 and fields.get(key, value) == value else ""

    def field(*aliases):
        # Missing damage contributes zero. A conflicting field invalidates the total.
        values = {fields[name] for name in aliases if name in fields}
        if len(values) > 1:
            return ""
        return next(iter(values), None)

    sockets = field("보조 홈", "Support Sockets") if gem else None
    if sockets is None:
        sockets = field("홈", "Sockets") or ""
    count = int(sockets) if re.fullmatch(r"[1-6]", sockets) else 0
    if re.fullmatch(r"[RGBWASD](?:(?:\s+|\s*-\s*)[RGBWASD]){0,5}", sockets):
        count = sum(c.isalpha() for c in sockets)
    if count:
        key, label = ("misc.gem_sockets", "젬 소켓") if gem else ("equipment.total_augment_sockets", "소켓")
        yield dict(id=key, label=f"{label} {count}개", roll=count, minimum=count)
    if gem:
        return

    quality = re.fullmatch(r"\+?([1-9][0-9]?|100)\s*%(?:\s*\((?:증강|augmented)\))?",
                           field("퀄리티", "Quality") or "")
    if quality:
        yield _mod("type.quality", f"퀄리티 {quality[1]}%", int(quality[1]))

    # Compare the displayed total, which already includes local modifiers.
    for key, label, aliases in (
        ("ar", "방어도", ("방어도", "Armour")),
        ("ev", "회피", ("회피", "회피 수치", "Evasion Rating", "Evasion")),
        ("es", "에너지 보호막", ("에너지 보호막", "Energy Shield")),
        ("ward", "룬 수호", ("룬 수호", "Runic Ward")),
        ("spirit", "정신력", ("정신력", "Spirit")),
    ):
        match = re.fullmatch(r"\+?([1-9][0-9]{0,5}|[1-9][0-9]{0,2}[,\s][0-9]{3})(?:\s*\((?:증강|augmented)\))?",
                             field(*aliases) or "")
        if match:
            roll = int(re.sub(r"[,\s]", "", match[1]))
            yield _mod("equipment." + key, f"{label} {roll:,}", roll)

    for key, label, *aliases in (("crit", "치명타 확률", "Critical Hit Chance", "치명타 명중 확률", "[Critical|치명타 명중] 확률"),
                                 ("block", "막기 확률", "Chance to Block")):
        match = re.fullmatch(r"([0-9]{1,3}(?:\.[0-9]{1,2})?)\s*%(?:\s*\((?:증강|augmented)\))?",
                             field(label, *aliases) or "")
        if match and 0 < float(match[1]) <= 100:
            yield _mod("equipment." + key, f"{label} {match[1]}%", float(match[1]),
                       len(match[1].partition(".")[2]))

    # Displayed damage already includes quality, local affixes and socketed runes.
    speed = re.fullmatch(r"([0-9]{1,2}(?:\.[0-9]{1,3})?)(?:\s*\((?:증강|augmented)\))?",
                         field("초당 공격 횟수", "Attacks per Second") or "")
    if speed and float(speed[1]) > 0:
        aps = float(speed[1])
        physical = _damage(field("물리 피해", "Physical Damage"))
        chaos = _damage(field("카오스 피해", "Chaos Damage"))
        combined = field("원소 피해", "Elemental Damage")
        elements = [_damage(field(ko, en)) for ko, en in (
            ("화염 피해", "Fire Damage"), ("냉기 피해", "Cold Damage"), ("번개 피해", "Lightning Damage"))]
        elemental = sum(elements) if None not in elements else None
        if combined is not None:
            # The combined line can include more elements, never less damage than those shown.
            amount = _damage(combined)
            elemental = amount if amount is not None and elemental is not None and amount >= elemental else None
        damage_types = (physical, chaos, elemental)
        total = sum(damage_types) if None not in damage_types else None
        for key, label, damage in (("equipment.dps", "총 DPS", total),
                                   ("equipment.pdps", "물리 DPS", physical),
                                   ("equipment.edps", "원소 DPS", elemental)):
            if not damage:
                continue
            roll = round(damage * aps, 1)
            if roll:
                yield _mod(key, f"{label} {roll:.1f}".removesuffix(".0"), roll)
        yield _mod("equipment.aps", f"초당 공격 횟수 {speed[1]}", aps, decimals=max(2, len(speed[1].partition(".")[2])))

    level = field("아이템 레벨", "Item Level") or ""
    if re.fullmatch(r"[1-9]\d?|100", level):
        yield dict(id="type.ilvl", label=f"아이템 레벨 {level}", roll=int(level), minimum=min(int(level), level_cap))


def _waystone(lines):
    fields = {}
    for line in lines:
        key, sep, value = line.replace("：", ":").partition(":")
        if sep:
            fields.setdefault(key.strip(), set()).add(value.strip().translate(NUMBER_FORMS))
    for key, label, *aliases in (
        ("iir", "아이템 희귀도", "Item Rarity"), ("packsize", "무리 규모", "Pack Size"),
        ("rare_monsters", "몬스터 희귀도", "Monster Rarity"),
        ("magic_monsters", "몬스터 효율", "Monster Effectiveness"),
        ("bonus", "경로석 출현 확률", "Waystone Drop Chance"),
        ("revives", "부활 횟수", "부활 가능 횟수", "Revives Available"),
    ):
        values = set().union(*(fields.get(name, ()) for name in (label, *aliases)))
        unit = "" if key == "revives" else "%"
        match = re.fullmatch(rf"\+?([1-9][0-9]{{0,2}}){unit}(?:\s*\((?:증강|augmented)\))?",
                             values.pop()) if len(values) == 1 else None
        if match:
            roll = int(match[1])
            mod = _mod("map.map_" + key, f"{label} {'+' if unit else ''}{roll}{unit or '회'}", roll)
            yield mod if unit else {**mod, "minimum": roll}


# A second clipboard header would mix prices, stacks or corruption flags.
_EXTRA_ITEM = re.compile(
    r"^[ \t]*(?:(?:Rarity|(?:아이템 )?(?:등급|희귀도))[ \t]*[:：][ \t]*)?"
    r"(?:" + "|".join((*RARITY, *RARITY.values())) + r")[ \t]*\n"
    r"(?:[^\n]{1,100}\n){1,2}-{5,}[ \t]*$", re.MULTILINE)


_RARITY_LINE = re.compile(r"((?:Rarity|(?:아이템 )?(?:등급|희귀도)) ?[:：] ?)?(?:"
                          + "|".join((*RARITY, *RARITY.values())) + ")")


def _second_item(details):
    """Find another item's header even if its separator is missing."""
    rows = [row.strip() for row in details.splitlines()]
    for index, row in enumerate(rows):
        match = _RARITY_LINE.fullmatch(row)
        if not match:
            continue
        if match[1]:
            return True
        # A lone "희귀" may be part of a description. Names of an item must follow.
        data = catalog()
        names = {*data["ITEM"], *data["GEM"], *_KAKAO_BASES, *data["ITEM"].values(), *data["GEM"].values()} - {None}
        following = [f" {name} " for name in rows[index + 1:index + 3]]
        if any(f" {name} " in line for name in names for line in following):
            return True
    return False


def catalog(filename="ko.json"):
    data = json.loads(Path(__file__).with_name(filename).read_text(encoding="utf8"))
    if filename == "ko.json":
        # Official trade names missing or outdated in the community translation.
        data["UNIQUE"].update({
            "도로의 전사": "The Road Warrior", "비르나바스": "Byrnabas",
            "로라타의 파편": "Splinter of Lorrata", "녹아내린 신조": "Molten Tenet",
            "에슈테라의 길": "Eshtera's Path", "사프린의 결의": "Safrin's Resolve",
            "자이다의 장수": "Zaida's Longevity", "면죄의 맹약": "Pledge of Absolution",
            "브린덴의 뿔": "Horns of Brynden", "몽상": "Reverie",
            "살을 에는 강풍": "The Biting Gale", "나오마의 맹세": "Vow of Naoma",
        })
    return data


def longer_bases(base):
    """Other Korean or English bases that contain this one, such as a runeforged version."""
    bases = catalog()["ITEM"]
    return [name for name in {*bases, *bases.values(), *_KAKAO_BASES} if name and name != base and f" {base} " in f" {name} "]


@lru_cache(maxsize=1)
def stat_variants():
    return catalog("stat_variants.json")


def trade_material(name):
    # Matches the same static ID and currency type in both official markets.
    pairs = catalog("trade_materials.json")
    if name in pairs:
        return name, pairs[name]
    return next(((ko, en) for ko, en in pairs.items() if en == name), None)


def official_only(name):
    """Whether poe.ninja has no estimate for this Korean or English name."""
    if name == "알두르의 유산":  # Aldur's Legacy is a rune, unlike every "Legacy of ..." item.
        return False
    return (name.startswith(("Omen of ", "Legacy of ")) or name in (
                "Breachstone", "Inscribed Ultimatum", "Simulacrum", "Soul Core of Vizoma", "Exotic Coinage", "Albino Rhoa Feather",
                "균열석", "새겨진 결전", "복제된 영토", "비조마의 영혼 핵", "특이한 주화", "흰 로아 깃털",
                "혈귀의 정수", "혈속박 정수", "균열 파편", "룬 파편", "복제된 영토 파편", "탄원 파편")
            or name.endswith((" Barya", "바리야", " Crisis Fragment", " Calamity Fragment", " 위기 조각", " 대재난 조각",
                              " 에센스", " 기폭제", " 징조", "의 유산"))
            or not {"Essence", "Catalyst", "Splinter", "Liquid", "액체"}.isdisjoint(name.split()))


def _area_level(details):
    levels = set()
    for row in re.findall(r"(?m)^(?:지역 레벨|Area Level) *[:：](.*)$", details):
        match = re.fullmatch(r" *([1-9][0-9]?|100)(?: *\((?:증강|augmented)\))? *", row.translate(NUMBER_FORMS))
        levels.add(int(match[1]) if match else None)
    # Dropping an unreadable level would silently search every level instead.
    if None in levels or len(levels) > 1:
        raise ValueError("지역 레벨 수치를 확인할 수 없습니다. 아이템을 다시 복사해 주세요.")
    return levels.pop() if levels else None


def _unique(label, base, data):
    # These Korean bases each refer to two English types. Only resolve known pairs.
    english = {
        ("낙원으로 열린 창", "방벽 거대 방패"): "Barricade Tower Shield",
        ("왕의 광분", "재껍질 부적"): "Ashbark Talisman",
        ("성벽 랩터", "팽팽한 석궁"): "Tense Crossbow",
    }.get((label, base), data["ITEM"].get(base))
    name = data["UNIQUE"].get(label)
    if not name or not english:
        raise ValueError(UNKNOWN)
    return dict(label=label, name=name, base=english)


def parse(raw):
    from .capture import clean_notices
    # A non-breaking space inside a field name must not hide a stack count
    # or turn a gem's required character level into its search level.
    lines = normalize("NFC", raw).lstrip("\ufeff").strip().splitlines()
    # Match linked status markers, notes and stats against the same visible text.
    raw = "\n".join(" ".join((_plain(line) if "[" in line else line).split()) for line in lines)
    raw = clean_notices(raw)
    raw = re.split(r"(?m)^[ \t]*(?:메모|Note)[ \t]*[:：]", raw, maxsplit=1)[0]
    header, *parts = re.split(r"\n-{5,}[ \t]*(?:\n|$)", raw, maxsplit=1)
    lines = header.splitlines()
    item_class = ""
    if lines and re.match(r"^(아이템 (종류|클래스|분류)|Item Class)\s*[:：]", lines[0]):
        item_class = lines.pop(0).replace("：", ":").partition(":")[2].strip()
    if not parts or len(lines) not in (2, 3) or any(not s or len(s) > 100 for s in lines):
        raise ValueError(UNKNOWN)
    details = parts[0]
    if _EXTRA_ITEM.search(details) or _second_item(details):
        raise ValueError("여러 아이템이 함께 복사됐습니다. 아이템 하나만 다시 선택해 주세요.")
    kind, *names = lines
    kind = re.sub(r"^(아이템 희귀도|희귀도|아이템 등급|등급|Rarity)\s*[:：]\s*", "", kind)
    rarity = RARITY.get(kind, kind)
    if rarity in ("Gem", "Currency") and len(names) != 1:
        raise ValueError(UNKNOWN)
    name = names[0]
    item = dict(label=name, rarity=rarity, baseLabel=names[-1], mods=[], selected=[],
                corrupted=bool(re.search(r"(?m)^(?:타락|두 번 타락|Corrupted|Twice Corrupted)$", details)))
    if re.search(r"(?m)^(?:두 번 타락|Twice Corrupted)$", details):
        item["twiceCorrupted"] = True
    uncut = len(names) == 1 and name.startswith("미가공 ") and "젬" in name
    if uncut and rarity in ("Magic", "Rare", "Unique"):
        raise ValueError(UNKNOWN)
    stack_rows = re.findall(r"(?m)^(?:중첩 ?개수|Stack Size)(?=$|[ :：])(.*)$", details)
    rune = item_class in ("룬", "Rune", "Runes") or name.endswith(" 룬")
    stackable = not uncut and len(names) == 1 and rarity not in ("Gem", "Rare", "Magic", "Unique")
    trade_only = stackable and (official_only(name) or trade_material(name) is not None)
    if stackable and (rarity == "Currency" or stack_rows or rune or trade_only):
        counts = _stack(stack_rows) if stack_rows else (1, None)
        if not counts or not 1 <= counts[0] <= 1_000_000:
            raise ValueError("아이템 중첩 개수를 확인해 주세요.")
        item.update(rarity="Currency", stack=counts[0])
        if counts[1] is not None:
            item["maxStack"] = counts[1]
        if trade_only:
            item["officialOnly"] = True
        if name.endswith(("바리야", " Barya")) or name in ("새겨진 결전", "Inscribed Ultimatum"):
            area = _area_level(details)
            if area:
                item.update(areaLevel=area, baseLabel=f"지역 레벨 {area} 이상")
        return item
    unidentified = re.search(r"(?m)^(?:(?:미확인|미식별|미감정)(?: 아이템)?|Unidentified)"
                             r"(?: ?[（(][^()（）\n]+[)）])?$", details)
    if unidentified and rarity != "Unique":
        raise ValueError("미확인 아이템입니다. 감정한 뒤 다시 조회해 주세요.")
    if rarity not in RARITY.values():
        raise ValueError(UNKNOWN)

    # Build only for this capture. No resident item catalog or game inventory.
    data = catalog()
    bases = data["GEM"] if rarity == "Gem" and not uncut else data["ITEM"]
    if rarity in ("Normal", "Magic", "Rare"):
        bases.update(dict.fromkeys(_KAKAO_BASES))
    elif rarity == "Gem" and not uncut:
        bases.setdefault(_KAKAO_GEM, None)
    base = names[-1]
    if rarity == "Magic" and base not in bases:
        # A magic prefix/suffix can surround a multi-word base. Do not pick
        # between equally specific names by the order of the translation file.
        # "풍성한 환영 서판 - 복제된 영토" ends with a suffix that is also an item name.
        padded = f" {base.partition(' - ')[0]} "
        matches = [k for k in bases if f" {k} " in padded]
        if matches:
            longest = max(map(len, matches))
            candidates = [k for k in matches if len(k) == longest]
            if len(candidates) != 1:
                raise ValueError(UNKNOWN)
            base = candidates[0]
    if base not in bases:
        base = re.sub(r"^(?:상급|특출난|Superior|Exceptional) ", "", base)
    item["baseLabel"] = base
    detail_lines = details.splitlines()
    if rarity == "Gem" or uncut:
        properties = re.split(r"(?m)^(?:요구 ?사항|Requirements|Requires)", "\n".join(detail_lines), maxsplit=1)[0]
        # The name is a fallback only if the clipboard has no level field.
        suffix = re.search(r" *\(([0-9]{1,3}) *레벨\)$", name.translate(NUMBER_FORMS)) if uncut else None
        named_level = int(suffix[1]) if suffix else None
        level = _gem_number(properties, "(?:젬 ?)?레벨|(?:Gem )?Level", fallback=named_level)
        if uncut:
            if not level or (suffix and named_level != level):
                raise ValueError("미가공 젬 레벨을 확인할 수 없습니다. 아이템을 다시 복사해 주세요.")
            stem = name[:suffix.start()] if suffix else name
            base = f"{stem} ({level}레벨)"
        item.update(rarity="Gem", base=bases.get(base),
                    uncut=uncut, level=level, quality=_gem_number(properties, "퀄리티|Quality", quality=True), baseLabel=base)
    else:
        item["base"] = bases.get(base)
        if re.search(r"(?m)^(?:복제|복제됨|복제된|Mirrored)$", details):
            item["mirrored"] = True
        if re.search(r"(?m)^(?:축성|축성됨|축성된|Sanctified)$", details):
            item["sanctified"] = True
        if rarity == "Unique":
            if unidentified:
                choices = catalog("unique_bases.json").get(base)
                if not choices:
                    raise ValueError("이 기본형의 고유 아이템 후보가 없습니다. 감정한 뒤 다시 조회해 주세요.")
                item.update(label=base, uniqueChoices=[_unique(label, base, data) for label in choices])
                return item
            item.update(_unique(name, base, data))
        # "|" joins every trade ID that is printed with the same Korean text.
        data["mods"].update((key, "|".join(ids)) for key, ids in stat_variants().items())
        unread, known = [], set()
        # Flasks and charms print their fixed effect, such as "화염 저항 +25%", beside
        # the charges. Only the lines after the item level are options to search.
        match = re.search(r"(?m)^(?:아이템 레벨|Item Level)[ \t]*[:：]", details)
        charged = match and re.search(r"(?m)^(?:현재 충전량|Currently has \d+ Charges?)", details[:match.start()])
        option_lines = details[match.start():].splitlines() if charged else detail_lines
        item["mods"] = list(_mods(option_lines, data["mods"], unread, known,
                                  "sanctum" if base.endswith(" 유물") else "explicit",
                                  # Unique items do not follow the usual split.
                                  item_class if rarity in ("Rare", "Magic") else ""))

        def fixed(kind, ident):
            # Skip what every copy of this base or unique item has anyway.
            return "|" not in ident and (rarity in ("Normal", "Unique") or kind == "implicit" and not item["corrupted"])

        if not base.startswith("경로석 ("):
            item["mods"].extend(list(_flags(option_lines, item["mods"], unread, known, "explicit", fixed)))
        # Flasks, charms and maps print fixed properties that look like options.
        # Recognized options are named on every item.
        if rarity not in ("Rare", "Magic") or item_class not in (*_LEVEL_CAPS, "주얼", "Jewels"):
            unread = [text for text in unread if text in known]
        unread = list(dict.fromkeys(unread))
        if unread:
            item["unread"] = unread[:8]
            if len(unread) > 8:
                item["unreadCount"] = len(unread)
        if rarity in ("Rare", "Magic"):
            # Start with at most two matching affixes.
            item["selected"] = [i for i, m in enumerate(item["mods"])
                                if m["id"].startswith(("explicit.", "sanctum.")) and not m.get("flag") and not m.get("manual") and not m.get("reduced")
                                and not (("variants" in m or m.get("tradeId", "").rpartition("_")[2] in _LOCAL)
                                         and m["label"].startswith(_DEFENCES))][:2]
    if not item.get("base") and not (rarity in ("Normal", "Magic", "Rare") and base in _KAKAO_BASES
                                     or rarity == "Gem" and base == _KAKAO_GEM):
        raise ValueError(UNKNOWN)
    if not uncut:
        if base.startswith("경로석 ("):
            # Most waystone affixes are downsides. Compare the rewards they add up to.
            item["mods"].extend(_waystone(detail_lines))
            item["selected"] = [i for i, m in enumerate(item["mods"]) if m["id"] in ("map.map_iir", "map.map_packsize")]
        cap = _LEVEL_CAPS.get(item_class, 100) if rarity in ("Normal", "Magic", "Rare") else 100
        item["mods"].extend(_properties(_property_lines(detail_lines), rarity == "Gem", cap))
    return item
