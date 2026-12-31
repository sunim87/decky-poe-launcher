"""Korean adaptation of ExileDeck v1.2.0 parse, parse_mods and calc_min (MIT)."""
import json
from itertools import combinations
from pathlib import Path
import re
from unicodedata import normalize

RARITY = {"일반": "Normal", "마법": "Magic", "희귀": "Rare", "고유": "Unique",
          "젬": "Gem", "화폐": "Currency"}
KINDS = {"고정": "implicit", "고정 속성 부여": "implicit", "분열": "fractured", "분열된": "fractured",
         "룬": "rune", "향상": "enchant", "훼손된": "desecrated", "제작된": "crafted"}
SOURCES = {kind: label for label, kind in reversed(KINDS.items())}
# In the catalog, a hyphen directly after % separates the ends of a range.
NUMBER = re.compile(r"(?<!%)-?\d+(?:\.\d+)?")
ELEMENTS = {"화염 저항 #%": 1, "냉기 저항 #%": 1, "번개 저항 #%": 1, "모든 원소 저항 #%": 3,
            "화염 및 냉기 저항 #%": 2, "화염 및 번개 저항 #%": 2, "냉기 및 번개 저항 #%": 2,
            "화염 및 카오스 저항 #%": 1, "냉기 및 카오스 저항 #%": 1, "번개 및 카오스 저항 #%": 1}
ATTRIBUTES = {"힘 #": 1, "민첩 #": 1, "지능 #": 1, "모든 능력치 #": 3,
              "힘 및 민첩 #": 2, "힘 및 지능 #": 2, "민첩 및 지능 #": 2}
UNKNOWN = "이 아이템의 한글 이름을 확인하지 못했습니다. 감정된 장비나 화폐를 선택해 주세요."


def _number(raw, label, *, stack=False):
    number = r"[0-9]{1,10}|[0-9]{1,3}(?:[ ,\u00a0\u202f][0-9]{3}){1,2}"
    suffix = fr"(?:/[ \t]*(?=[1-9])(?:{number})[ \t]*)?$" if stack else r"(?:%|/|\(|$)"
    matches = re.findall(fr"(?m)^[ \t]*(?:{label})[ \t]*[:：][^\S\n]*\+?({number})[^\S\n]*{suffix}", raw)
    values = {int(re.sub(r"[\s,]", "", n)) for n in matches}
    if len(values) > 1:
        raise ValueError("같은 항목에 서로 다른 수치가 있습니다. 아이템을 다시 복사해 주세요.")
    return next(iter(values), None)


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
                # A total is still possible when the individual trade ID is absent or ambiguous.
                if number or (key == "모든 능력치 #" and kind in ("explicit", "fractured", "rune")):
                    return number, key, [tokens[i] for i in positions]
    return None, None, []


def _mod(ident, label, roll, decimals=0):
    if decimals:
        step = .01 if decimals > 1 or roll < 1 else .1
        return dict(id=ident, label=label, minimum=min(roll, max(.01, round(roll * .8, 2))), roll=roll, step=step)
    minimum = max(1, int(roll * .8)) if roll == int(roll) else min(roll, round(roll * .8, 2))
    return dict(id=ident, label=label, minimum=minimum, roll=roll)


def _mods(lines, table):
    seen = set()
    resistance = attributes = count = 0
    for label in lines:
        if not label or len(label) > 140 or label.startswith("{") or "#" in label or "+-" in label:
            continue
        kind = "explicit"
        label = " ".join(label.split()).removesuffix(" — 변경이 불가능한 값")
        label = re.sub(r"(?<=\d)[ ,](?=\d{3}(?!\d))", "", label)
        label = re.sub(r"(?<=\d)\([+-]?\d+(?:\.\d+)?[-~–][+-]?\d+(?:\.\d+)?\)", "", label)
        tag = re.search(r"\s*\(([^()]+)\)$", label)
        if tag:
            kind = KINDS.get(tag[1], tag[1])
            if kind != "explicit" and kind not in SOURCES:
                continue
            label = label[:tag.start()]
        number, key, tokens = _roll(label, kind, table)
        values = [float(s) for s in tokens]
        if not values or (kind, number or key) in seen or max(map(abs, values)) > 1_000_000:
            continue
        seen.add((kind, number or key))
        roll = sum(values) / len(values)
        resistance += ELEMENTS.get(key, 0) * roll
        attributes += ATTRIBUTES.get(key, 0) * roll
        if not number or min(values) <= 0 or count >= 12:
            continue
        if kind in SOURCES:
            label += f" ({SOURCES[kind]})"
        decimals = max(len(t.partition(".")[2]) for t in tokens)
        mod = _mod(f"{kind}.stat_{number}", label, roll, decimals)
        if mod["minimum"]:
            yield mod
            count += 1
    if resistance >= 1:
        yield _mod("pseudo.pseudo_total_elemental_resistance", f"총 원소 저항 +{resistance:g}%", resistance)
    if attributes >= 1:
        yield _mod("pseudo.pseudo_total_attributes", f"총 능력치 +{attributes:g}", attributes)


def _damage(value):
    if value is None:
        return 0
    # A comma may group thousands or separate complete damage ranges.
    number = r"(\d{1,2}[\s,]\d{3}|\d{1,5})"
    span = re.compile(fr"{number}\s*[-~–]\s*{number}(?:\s*\([^()]*\))?\s*(?:,\s*(?=\d)|$)")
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


def _properties(lines, gem):
    fields = {}
    for line in lines:
        key, sep, value = line.replace("：", ":").partition(":")
        if sep:
            key, value = key.strip(), value.strip()
            fields[key] = value if len(line) <= 140 and fields.get(key, value) == value else ""

    def field(ko, en):
        return fields.get(ko, fields.get(en))

    sockets = field("홈", "Sockets") or ""
    if gem:
        sockets = field("보조 홈", "Support Sockets") or sockets
    count = int(sockets) if re.fullmatch(r"[1-6]", sockets) else 0
    if re.fullmatch(r"[RGBWASD](?:(?:\s+|\s*-\s*)[RGBWASD]){0,5}", sockets):
        count = sum(c.isalpha() for c in sockets)
    if count:
        key, label = ("misc.gem_sockets", "젬 소켓") if gem else ("equipment.total_augment_sockets", "소켓")
        yield dict(id=key, label=f"{label} {count}개", roll=count, minimum=count)
    if gem:
        return

    # Displayed damage already includes quality, local affixes and socketed runes.
    speed = re.fullmatch(r"(\d{1,2}(?:\.\d{1,3})?)(?:\s*\([^()]*\))?",
                         field("초당 공격 횟수", "Attacks per Second") or "")
    if speed:
        physical = _damage(field("물리 피해", "Physical Damage"))
        damage_types = [physical, _damage(field("카오스 피해", "Chaos Damage"))]
        elemental = field("원소 피해", "Elemental Damage")
        if elemental is not None:
            damage_types.append(_damage(elemental))
        else:
            damage_types.extend(_damage(field(ko, en)) for ko, en in (
                ("화염 피해", "Fire Damage"), ("냉기 피해", "Cold Damage"), ("번개 피해", "Lightning Damage")))
        # An unreadable range would make the total misleading even if physical DPS is known.
        total = sum(damage_types) if None not in damage_types else None
        for key, label, damage in (("equipment.dps", "총 DPS", total), ("equipment.pdps", "물리 DPS", physical)):
            if not damage:
                continue
            roll = round(damage * float(speed[1]), 1)
            if roll:
                yield _mod(key, f"{label} {roll:g}", roll)

    level = field("아이템 레벨", "Item Level") or ""
    if re.fullmatch(r"[1-9]\d?|100", level):
        yield dict(id="type.ilvl", label=f"아이템 레벨 {level}", roll=int(level), minimum=int(level))


def parse(raw):
    raw = normalize("NFC", raw.replace("\r", "").strip())
    unidentified = re.search(r"(?m)^[ \t]*(?:미확인|Unidentified)(?:[\s(]|$)", raw)
    raw = re.split(r"(?m)^[ \t]*(?:메모|Note)[ \t]*[:：]", raw, maxsplit=1)[0]
    header, *parts = re.split(r"\n-{5,}[ \t]*(?:\n|$)", raw, maxsplit=1)
    lines = [line.strip() for line in header.splitlines()]
    item_class = ""
    if lines and re.match(r"^(아이템 (종류|클래스|분류)|Item Class)\s*[:：]", lines[0]):
        item_class = lines.pop(0).replace("：", ":").partition(":")[2].strip()
    if not parts or len(lines) not in (2, 3) or any(not s or len(s) > 100 for s in lines):
        raise ValueError(UNKNOWN)
    kind, *names = lines
    kind = re.sub(r"^(아이템 희귀도|희귀도|아이템 등급|등급|Rarity)\s*[:：]\s*", "", kind)
    rarity = RARITY.get(kind, kind)
    name = names[0]
    item = dict(label=name, rarity=rarity, baseLabel=names[-1], mods=[], selected=[],
                corrupted=bool(re.search(r"(?m)^[ \t]*(?:타락|두 번 타락|Corrupted)[ \t]*$", raw)))
    uncut = name.startswith("미가공 ") and "젬" in name
    stacked = re.search(r"(?m)^[ \t]*(?:중첩 개수|Stack Size)[ \t]*[:：]", raw)
    rune = item_class in ("룬", "Rune", "Runes") or name.endswith(" 룬")
    if (not uncut and len(names) == 1 and rarity not in ("Gem", "Rare", "Magic", "Unique")
            and (rarity == "Currency" or stacked or rune)):
        stack = _number(raw, "중첩 개수|Stack Size", stack=True) if stacked else 1
        if not stack or stack > 1_000_000:
            raise ValueError("아이템 중첩 개수를 확인해 주세요.")
        item.update(rarity="Currency", stack=stack)
        return item
    if rarity not in RARITY.values() or unidentified:
        raise ValueError(UNKNOWN)

    # Build only for this capture. No resident item catalog or game inventory.
    data = json.loads(Path(__file__).with_name("ko.json").read_text(encoding="utf8"))
    bases = data["GEM"] if rarity == "Gem" and not uncut else data["ITEM"]
    base = names[-1]
    if rarity == "Magic" and base not in bases:
        matches = [k for k in bases if " " + k + " " in " " + base + " "]
        if matches:
            base = max(matches, key=len)
    if base not in bases:
        base = re.sub(r"^(?:상급|특출난|Superior|Exceptional) ", "", base)
    item["baseLabel"] = base
    details = parts[0].splitlines()
    if rarity == "Gem" or uncut:
        properties = re.split(r"(?m)^[ \t]*(?:요구 ?사항|Requirements|Requires)", raw, maxsplit=1)[0]
        level = _number(properties, "(?:젬 )?레벨|(?:Gem )?Level")
        if uncut:
            suffix = re.search(r" \((\d+)레벨\)$", name)
            if suffix and level is None:
                level = int(suffix[1])
            if not level or (suffix and int(suffix[1]) != level):
                raise ValueError("미가공 젬 레벨을 확인할 수 없습니다. 아이템을 다시 복사해 주세요.")
            if not suffix:
                base = f"{name} ({level}레벨)"
        item.update(rarity="Gem", base=bases.get(base),
                    uncut=uncut, level=level, quality=_number(properties, "퀄리티|Quality"), baseLabel=base)
    else:
        item["base"] = bases.get(base)
        if rarity == "Unique":
            item["name"] = data["UNIQUE"].get(name)
            if not item["name"]:
                raise ValueError(UNKNOWN)
        item["mods"] = list(_mods(details, data["mods"]))
        if rarity in ("Rare", "Magic"):
            # ExileDeck's first-pass comparison uses at most two matching affixes.
            item["selected"] = [i for i, m in enumerate(item["mods"]) if m["id"].startswith("explicit.")][:2]
    if not item.get("base"):
        raise ValueError(UNKNOWN)
    if not uncut:
        item["mods"].extend(_properties(details, rarity == "Gem"))
    return item
