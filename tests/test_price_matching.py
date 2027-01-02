"""Listings that contradict the search must not set a price."""
from fractions import Fraction
from itertools import permutations
from statistics import median
import unittest
from unittest.mock import patch

from price_check import items, trade
from price_check.capture import _item

RING = "아이템 종류: 반지\n희귀도: 희귀\n시험\n황금 반지\n--------\n"
FIRE, COLD, GLOBAL_SPEED, LOCAL_SPEED = "3372524247", "4220027924", "681332047", "210067635"


def parse(text):
    return items.parse(_item(text.encode()))


def mod(kind, number, text):
    return dict(domain=kind, hash=f"stat.{kind}.stat_{number}", description=text)


def shown(name, value):
    return {"name": name, "values": [[value, 0]]}


class MatchTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(trade, "_guard", trade.TradeLimits()))
        trade._WAIT.clear()
        trade._listings.cache_clear()
        self.addCleanup(trade._WAIT.clear)
        self.addCleanup(trade._listings.cache_clear)
        self.request = self.enterContext(patch.object(trade, "_request"))

    def search(self, item, listings, selected=(), market="kakao", minimums=None, ids=None, **entry):
        """Price listings that ask 1, 2, 3... chaos and return the quote."""
        trade._WAIT.clear()
        trade._listings.cache_clear()
        ids = ids or "abcdefghij"[:len(listings)]
        self.request.side_effect = [{"id": "q", "result": list(dict.fromkeys(ids))}, {"result": [
            {"id": key, "item": {"league": "Standard", **listing},
             "listing": {"price": {"currency": "chaos", "amount": n}, **entry}}
            for n, (key, listing) in enumerate(zip(ids, listings), 1)]}]
        return trade.price(item, "Standard", list(selected), market, minimums)

    def amounts(self, *args, **options):
        return [row["amount"] for row in self.search(*args, **options)["rows"]]

    def index(self, item, ident):
        return next(i for i, m in enumerate(item["mods"]) if m["id"] == ident)

    def test_magic_name_of_a_more_specific_base_is_another_item(self):
        item = parse("아이템 종류: 활\n희귀도: 마법\n강력한 간수 활 - 강력\n--------\n아이템 레벨: 80")
        for market, lines, base in (
                ("kakao", ["룬벼림 간수 활", "강력한 룬벼림 간수 활 - 강력", "간수 활", "강력한 간수 활 - 강력"], "간수 활"),
                ("global", ["Runeforged Warden Bow", "Heavy Runeforged Warden Bow of Might", "Warden Bow",
                            "Heavy Warden Bow of Might"], "Warden Bow")):
            with self.subTest(market=market), patch.object(items, "catalog", wraps=items.catalog) as catalog:
                listings = [{"typeLine": line, "rarity": "Magic"} for line in lines]
                # An explicit base needs no guess from the name.
                listings.append({"typeLine": lines[0], "baseType": base, "rarity": "Magic"})
                self.assertEqual(self.amounts(item, listings, market=market), [3, 4, 5])
                self.assertEqual([c.args for c in catalog.call_args_list].count(()), 1)

    def test_area_level_below_the_search_is_left_out(self):
        for market, name, field in (("kakao", "진 바리야", "지역 레벨"), ("global", "Djinn Barya", "Area Level"),
                                    ("kakao", "새겨진 결전", "지역 레벨"), ("global", "Inscribed Ultimatum", "[AreaLevel|Area Level]")):
            with self.subTest(market=market, name=name):
                item = parse(f"희귀도: 화폐\n{name}\n--------\n지역 레벨: 72")
                listings = [{"baseType": name, **extra} for extra in (
                    {"properties": [shown(field, "30")]}, {"properties": [shown(field, "0")]},
                    {"properties": [shown(field, "72")]}, {"properties": [shown(field, "８０")]}, {},
                    {"properties": [shown(field, "?")]})]
                quote = self.search(item, listings, market=market, indexed="2020-01-01T00:00:00Z")
                self.assertEqual([row["amount"] for row in quote["rows"]], [3, 4, 5, 6])
                self.assertEqual((quote["groups"][0]["low"], quote["groups"][0]["median"], quote["excluded"]), (3, 4.5, 2))
                self.assertEqual(quote["recent"]["rows"], [])
                for pair in permutations((listings[0], listings[2])):
                    self.assertEqual(self.amounts(item, [*pair, listings[3]], market=market, ids="xxy"), [3])
        # Without a level in the copied text there is nothing to compare.
        item = parse("희귀도: 화폐\n진 바리야\n--------\n")
        self.assertEqual(self.amounts(item, [{"baseType": "진 바리야", "properties": [shown("지역 레벨", "30")]}]), [1])

    def test_revives_below_the_search_are_left_out(self):
        item = parse("희귀도: 희귀\n시험\n경로석 (15등급)\n--------\n부활 횟수: 2")
        revives = self.index(item, "map.map_revives")
        for market, base, field in (("kakao", "경로석 (15등급)", "부활 횟수"), ("kakao", "경로석 (15등급)", "부활 가능 횟수"),
                                    ("global", "Waystone (Tier 15)", "Revives Available")):
            with self.subTest(field=field):
                listings = [{"baseType": base, "properties": [shown(field, n)]} for n in ("0", "1", "2")] + [{"baseType": base}]
                self.assertEqual(self.amounts(item, listings, [revives], market), [3, 4])
                self.assertEqual(self.amounts(item, listings, [revives], market, [1]), [2, 3, 4])
                self.assertEqual(self.amounts(item, listings, [], market), [1, 2, 3, 4])

    def test_plain_option_is_not_shown_as_a_fractured_match(self):
        item = parse(RING + "화염 저항 +40% (분열된)")
        rows = self.search(item, [{"baseType": "황금 반지", "explicitMods": [mod(kind, FIRE, "화염 저항 +40%")]}
                                  for kind in ("explicit", "fractured")], [0])["rows"]
        self.assertNotIn("fractured.stat_" + FIRE, rows[0]["details"])
        self.assertIn("explicit.stat_" + FIRE, rows[0]["details"])
        self.assertIn("fractured.stat_" + FIRE, rows[1]["details"])

        labels = items.catalog("listing_stats.json")
        for priority in permutations(("explicit.stat_" + FIRE, "fractured.stat_" + FIRE)):
            for kind in ("explicit", "fractured"):
                details = trade._details({"explicitMods": [mod(kind, FIRE, "화염 저항 +40%")]}, labels, priority=priority)
                self.assertEqual([k for k in details if "stat_" in k], [f"{kind}.stat_{FIRE}"])
        # A search by the explicit ID does return the other sources.
        for captured, source in (("", "crafted"), ("", "fractured"), (" (제작된)", "explicit"), (" (훼손된)", "crafted")):
            item = parse(RING + "화염 저항 +40%" + captured)
            row, = self.search(item, [{"baseType": "황금 반지", "explicitMods": [mod(source, FIRE, "화염 저항 +40%")]}], [0])["rows"]
            self.assertIn(item["mods"][0]["id"], row["details"])

    def test_searched_local_option_is_compared_when_both_ids_are_present(self):
        item = parse("아이템 종류: 활\n희귀도: 희귀\n시험\n간수 활\n--------\n공격 속도 20% 증가")
        ident = item["mods"][0]["id"]
        self.assertEqual((ident, item["mods"][0]["tradeId"]), ("explicit.stat_" + GLOBAL_SPEED, "explicit.stat_" + LOCAL_SPEED))
        both = [mod("explicit", GLOBAL_SPEED, "공격 속도 2% 증가"), mod("explicit", LOCAL_SPEED, "공격 속도 20% 증가")]
        for mods in (*permutations(both), both[1:]):
            row, = self.search(item, [{"baseType": "간수 활", "explicitMods": list(mods)}], [0])["rows"]
            self.assertEqual(row["details"][ident], "공격 속도 20% 증가")
            self.assertEqual("공격 속도 2% 증가" in row["details"].values(), len(mods) == 2)

    def test_one_readable_roll_below_the_minimum_is_left_out(self):
        item = parse(RING + "화염 저항 +40%")
        fire = lambda text, kind="explicit": mod(kind, FIRE, text)
        listings = [{"baseType": "황금 반지", "explicitMods": mods} for mods in (
            [fire("화염 저항 +1%")], [fire("+31% to Fire Resistance")], [fire("화염 저항 -40%")],
            [fire("화염 저항 +32%")], [fire("화염 저항 +40%")],
            # The site may add sources up or know more than the text shows.
            [fire("화염 저항 +20%"), fire("화염 저항 +15%", "crafted")], [fire("화염 저항 +20%", "crafted")],
            [fire("PRIVATE")], [mod("explicit", COLD, "냉기 저항 +1%")], [])]
        quote = self.search(item, listings, [0])
        self.assertEqual([row["amount"] for row in quote["rows"]], [4, 5, 6, 7, 8, 9, 10])
        self.assertEqual((quote["groups"][0]["low"], quote["groups"][0]["median"], quote["excluded"]), (4, 7, 3))
        manual = [1] + [m["minimum"] for m in item["mods"][1:]]
        self.assertEqual(self.amounts(item, listings, [0], minimums=manual), [1, 2, 4, 5, 6, 7, 8, 9, 10])
        self.assertEqual(self.amounts(item, listings), list(range(1, 11)))
        total = self.index(item, "pseudo.pseudo_total_elemental_resistance")
        self.assertEqual(self.amounts(item, listings, [total]), list(range(1, 11)))

        # A reduction is searched as a negative maximum.
        item = parse(RING + "능력치 요구사항 20% 감소")
        listings = [{"baseType": "황금 반지", "explicitMods": [mod("explicit", "3639275092", f"능력치 요구사항 {n}% 감소")]}
                    for n in (5, 16, 25)]
        self.assertEqual(self.amounts(item, listings, [0]), [2, 3])
        # Ranges, rounded decimals and either-or options stay with the site's filter.
        item = parse(RING + "1초마다 생명력 2.00 재생")
        listings = [{"baseType": "황금 반지", "explicitMods": [mod("explicit", "3325883026", f"1초마다 생명력 {n} 재생")]}
                    for n in ("1", "1.5", "1.6", "2")]
        self.assertEqual(self.amounts(item, listings, [0]), [3, 4])
        item = parse("희귀도: 희귀\n시험\n간수 활\n--------\n공격 속도 20% 증가")
        self.assertIn("variants", item["mods"][0])
        listings = [{"baseType": "간수 활", "explicitMods": [mod("explicit", GLOBAL_SPEED, "공격 속도 2% 증가")]}]
        self.assertEqual(self.amounts(item, listings, [0]), [1])

    def test_displayed_equipment_below_the_minimum_is_left_out(self):
        armour = "아이템 종류: 갑옷\n희귀도: 희귀\n시험\n강철 판금 갑옷\n--------\n"
        bow = "아이템 종류: 활\n희귀도: 희귀\n시험\n간수 활\n--------\n"
        bases = {armour: ("강철 판금 갑옷", "Steel Plate"), bow: ("간수 활", "Warden Bow")}
        # Copied line, ID, searched minimum, names in listings, amounts just below and from the minimum.
        for head, line, ident, minimum, names, low, enough in (
                (armour, "방어도: 1,200 (증강)", "ar", 960, ("방어도", "Armour"), ("200", "959"), ("960", "1,300 (augmented)")),
                (armour, "회피: 1,200", "ev", 960, ("회피", "[Evasion|Evasion Rating]"), ("959",), ("960", "961")),
                (armour, "에너지 보호막: 100", "es", 80, ("에너지 보호막", "Energy Shield"), ("79",), ("80", "81")),
                (armour, "룬 수호: 100", "ward", 80, ("룬 수호", "Runic Ward"), ("79",), ("80", "81")),
                (armour, "정신력: 100", "spirit", 80, ("정신력", "Spirit"), ("79",), ("80", "81")),
                (armour, "막기 확률: 50%", "block", 40, ("막기 확률", "Chance to Block"), ("39%",), ("40%", "41%")),
                (bow, "치명타 확률: 10.00%", "crit", 8, ("치명타 확률", "Critical Hit Chance"), ("7.98%", "7.00%"), ("8.00%", "8.01%")),
                (bow, "초당 공격 횟수: 1.50", "aps", 1.2, ("초당 공격 횟수", "Attacks per Second"), ("1.18", "1.00"), ("1.20", "1.21"))):
            item = parse(head + line)
            index = self.index(item, "equipment." + ident)
            self.assertEqual(item["mods"][index]["minimum"], minimum)
            for market, name, base in zip(("kakao", "global"), names, bases[head]):
                with self.subTest(ident=ident, market=market):
                    quality = shown("퀄리티" if market == "kakao" else "Quality", "+20%")
                    listings = [{"baseType": base, "properties": [quality, shown(name, text)]} for text in (*low, *enough)]
                    # A missing, unreadable or contradictory number proves nothing.
                    listings += [{"baseType": base}, {"baseType": base, "properties": [shown(name, "PRIVATE")]},
                                 {"baseType": base, "properties": [shown(name, low[0]), shown(name, enough[0])]}]
                    quote = self.search(item, listings, [index], market)
                    kept = list(range(len(low) + 1, len(listings) + 1))
                    self.assertEqual([row["amount"] for row in quote["rows"]], kept)
                    self.assertEqual((quote["groups"][0]["low"], quote["groups"][0]["count"], quote["excluded"]),
                                     (kept[0], len(kept), len(low)))
                    self.assertIn("equipment." + ident, quote["rows"][0]["details"])
                    everything = list(range(1, len(listings) + 1))
                    self.assertEqual(self.amounts(item, listings, [], market), everything)
                    self.assertEqual(self.amounts(item, listings, [index], market, [.1] * len(item["mods"])), everything)
                    for pair in permutations((listings[0], listings[len(low)])):
                        self.assertEqual(self.amounts(item, [*pair, listings[len(low) + 1]], [index], market, ids="xxy"), [3])
                    with self.assertRaisesRegex(ValueError, "검색 기준보다 낮은"):
                        self.search(item, listings[:1], [index], market)

    def test_defence_that_could_reach_the_minimum_with_quality_is_kept(self):
        item = parse("아이템 종류: 갑옷\n희귀도: 희귀\n시험\n강철 판금 갑옷\n--------\n방어도: 1,200")
        def listing(armour, quality=None):
            return {"baseType": "강철 판금 갑옷", "properties": [
                *([shown("퀄리티", quality)] if quality else []), shown("방어도", armour)]}
        # 800 at 0% and 880 at 10% are both 960 at 20%.
        listings = [listing("799"), listing("800"), listing("959"), listing("879", "+10%"), listing("880", "+10%"),
                    listing("959", "+20%"), listing("959", "+30%"), listing("960", "+30%")]
        self.assertEqual(self.amounts(item, listings, [self.index(item, "equipment.ar")]), [2, 3, 5, 8])

    def test_exact_quality_ties_are_kept(self):
        # Copied armour, its minimum, then (shown, quality) from just below to just above each tie.
        for copied, minimum, cases, kept in (
                (1275, 1020, [(874, 3), (875, 3), (876, 3), (850, 0), (935, 10), (1020, 20), (1019, 25)], [2, 3, 4, 5, 6]),
                (1125, 900, [(801, 7), (802, 7), (803, 7), (899, 20), (900, 20), (899, 21), (900, 21)], [2, 3, 5, 7])):
            item = parse(f"아이템 종류: 갑옷\n희귀도: 희귀\n시험\n강철 판금 갑옷\n--------\n방어도: {copied:,}")
            index = self.index(item, "equipment.ar")
            self.assertEqual(item["mods"][index]["minimum"], minimum)
            for market, base, armour, quality in (("kakao", "강철 판금 갑옷", "방어도", "퀄리티"),
                                                  ("global", "Steel Plate", "Armour", "Quality")):
                listings = [{"baseType": base, "properties": [shown(armour, str(a)), *([shown(quality, f"+{q}%")] if q else [])]}
                            for a, q in cases]
                quote = self.search(item, listings, [index], market)
                self.assertEqual([row["amount"] for row in quote["rows"]], kept)
                self.assertEqual((quote["groups"][0]["low"], quote["groups"][0]["median"]), (kept[0], median(kept)))
                # The printed number stays, whatever it was compared as.
                self.assertEqual(quote["rows"][0]["details"]["equipment.ar"], f"방어도 {cases[kept[0] - 1][0]}")

    def test_quality_comparison_agrees_with_rational_numbers(self):
        for ident, scaled in (("ar", True), ("ev", True), ("es", True), ("ward", True), ("spirit", True), ("block", False)):
            for quality in range(0, 31):
                for shown_value in range(1, 1200, 7 if scaled else 97):
                    mod_ = {"id": "equipment." + ident, "label": f"값 {shown_value:,}", "roll": shown_value}
                    highest = Fraction(2 * shown_value + 1, 2)
                    if scaled:
                        highest *= Fraction(max(120, 100 + quality), 100 + quality)
                    for lower in (highest.__floor__(), highest.__floor__() + 1):
                        self.assertIs(trade._falls_short(mod_, {mod_["id"]: lower}, quality), highest < lower,
                                      (ident, quality, shown_value, lower))

    def test_rounding_follows_the_printed_decimals(self):
        bow, shield = "희귀도: 희귀\n시험\n간수 활\n--------\n", "희귀도: 희귀\n시험\n금빛 타지\n--------\n"
        for copied, ident, minimum, names, cases in (
                (bow + "초당 공격 횟수: 1.50", "aps", 1.2, ("초당 공격 횟수", "Attacks per Second"),
                 # A whole 1 may stand for anything up to 1.5, but 1.199 only up to 1.1995.
                 [("1", 1), ("1.1", 0), ("1.2", 1), ("1.19", 0), ("1.20", 1), ("1.196", 0), ("1.199", 0), ("1.200", 1)]),
                (bow + "초당 공격 횟수: 1.50", "aps", 1.195, ("초당 공격 횟수", "Attacks per Second"),
                 [("1.18", 0), ("1.19", 1), ("1.194", 0), ("1.195", 1)]),
                (bow + "치명타 확률: 10.00%", "crit", 8, ("치명타 확률", "Critical Hit Chance"),
                 [("7%", 0), ("8%", 1), ("7.9%", 0), ("8.0%", 1), ("7.99%", 0), ("8.00%", 1)]),
                (shield + "막기 확률: 50%", "block", 40, ("막기 확률", "Chance to Block"),
                 [("39%", 0), ("40%", 1), ("39.9%", 0), ("40.0%", 1), ("39.51%", 0), ("39.99%", 0), ("40.00%", 1)]),
                (shield + "막기 확률: 50%", "block", 39.5, ("막기 확률", "Chance to Block"),
                 [("38%", 0), ("39%", 1), ("39.4%", 0), ("39.5%", 1)])):
            item = parse(copied)
            index = self.index(item, "equipment." + ident)
            minimums = [mod_["minimum"] for mod_ in item["mods"]]
            minimums[index] = minimum
            for market, name in zip(("kakao", "global"), names):
                with self.subTest(ident=ident, minimum=minimum, market=market):
                    base = item["baseLabel"] if market == "kakao" else item["base"]
                    listings = [{"baseType": base, "properties": [shown(name, text)]} for text, _ in cases]
                    listings += [{"baseType": base}]  # Nothing printed proves nothing.
                    self.assertEqual(self.amounts(item, listings, [index], market, minimums),
                                     [n for n, (_, keep) in enumerate([*cases, ("", 1)], 1) if keep])

    def test_option_tie_survives_binary_fractions(self):
        # 2.3 + .05 is below 2.35 in binary although both are the same decimal.
        item = parse(RING + "1초마다 생명력 2.93 재생")
        listings = [{"baseType": "황금 반지", "explicitMods": [mod("explicit", "3325883026", f"1초마다 생명력 {roll} 재생")]}
                    for roll in ("2.2", "2.3", "2.34", "2.35")]
        self.assertEqual(self.amounts(item, listings, [0], minimums=[2.35] * len(item["mods"])), [2, 4])

    def test_calculated_damage_stays_with_the_filter_of_the_site(self):
        item = parse("아이템 종류: 활\n희귀도: 희귀\n시험\n간수 활\n--------\n물리 피해: 100-200\n초당 공격 횟수: 1.50")
        listings = [{"baseType": "간수 활", "properties": [shown("물리 피해", "1-2"), shown("초당 공격 횟수", "1.50")]}]
        for ident in ("equipment.dps", "equipment.pdps"):
            self.assertEqual(self.amounts(item, listings, [self.index(item, ident)]), [1])

    def test_displayed_waystone_bonus_below_the_minimum_is_left_out(self):
        for label, ident, names in (
                ("무리 규모", "packsize", ("무리 규모", "Pack Size")), ("아이템 희귀도", "iir", ("아이템 희귀도", "Item Rarity")),
                ("몬스터 희귀도", "rare_monsters", ("몬스터 희귀도", "Monster Rarity")),
                ("몬스터 효율", "magic_monsters", ("몬스터 효율", "Monster Effectiveness")),
                ("경로석 출현 확률", "bonus", ("경로석 출현 확률", "Waystone Drop Chance"))):
            item = parse(f"희귀도: 희귀\n시험\n경로석 (15등급)\n--------\n{label}: +40%")
            index = self.index(item, "map.map_" + ident)
            for market, name, base in zip(("kakao", "global"), names, ("경로석 (15등급)", "Waystone (Tier 15)")):
                with self.subTest(ident=ident, market=market):
                    listings = [{"baseType": base, "properties": [shown(name, text)]}
                                for text in ("+10%", "+31%", "+32%", "+33% (augmented)", "?")] + [{"baseType": base}]
                    quote = self.search(item, listings, [index], market)
                    self.assertEqual([row["amount"] for row in quote["rows"]], [3, 4, 5, 6])
                    self.assertEqual((quote["groups"][0]["low"], quote["groups"][0]["median"], quote["excluded"]), (3, 4.5, 2))
                    self.assertEqual(self.amounts(item, listings, [index], market, [31]), [2, 3, 4, 5, 6])
                    self.assertEqual(self.amounts(item, listings, [], market), [1, 2, 3, 4, 5, 6])

    def test_another_source_does_not_hide_a_roll_below_the_minimum(self):
        korean, english = "화염 저항 +{}%", "+{}% to Fire Resistance"
        for tag, kind, others in ((" (고정)", "implicit", ("explicit", "crafted", "rune")),
                                  (" (분열된)", "fractured", ("explicit", "implicit")),
                                  (" (룬)", "rune", ("explicit", "implicit"))):
            item = parse(RING.replace("황금", "루비") + "화염 저항 +30%" + tag)
            index = self.index(item, f"{kind}.stat_{FIRE}")
            self.assertEqual(item["mods"][index]["minimum"], 24)
            for market, base in (("kakao", "루비 반지"), ("global", "Ruby Ring")):
                for own, other in permutations((korean, english)):
                    with self.subTest(kind=kind, market=market, own=own):
                        def listing(roll, *extra):
                            mods = {}
                            for source, text in ((kind, own.format(roll)), *extra):
                                where = source if source in ("implicit", "rune") else "explicit"
                                mods.setdefault(where + "Mods", []).append(mod(source, FIRE, text))
                            return {"baseType": base, **mods}
                        extra = [(source, other.format(5)) for source in others]
                        listings = [listing(roll, *more) for more in ((), *([e] for e in extra), extra) for roll in (10, 23, 24, 25)]
                        for start in range(0, len(listings), 4):
                            self.assertEqual(self.amounts(item, listings[start:start + 4], [index], market), [3, 4])
                        # Two lines of one source may be added up by the site.
                        self.assertEqual(self.amounts(item, [listing(10, (kind, own.format(15)))], [index], market), [1])
        # So may the other sources of an explicit search.
        for source in ("crafted", "fractured", "desecrated", "implicit", "rune"):
            item = parse(RING + "화염 저항 +30%")
            mods = {"explicitMods": [mod("explicit", FIRE, "화염 저항 +10%")]}
            where = source if source in ("implicit", "rune") else "explicit"
            mods.setdefault(where + "Mods", []).append(mod(source, FIRE, "화염 저항 +15%"))
            self.assertEqual(self.amounts(item, [{"baseType": "황금 반지", **mods}], [0]), [1])

    def test_swapped_ids_do_not_decide_the_price(self):
        # Neither the ID nor the text is known to be right, so the site's filter stands.
        item = parse(RING + "화염 저항 +40%")
        listings = [{"baseType": "황금 반지", "explicitMods": [mod("explicit", COLD, "화염 저항 +1%"), mod("explicit", FIRE, "냉기 저항 +38%")]}]
        self.assertEqual(self.amounts(item, listings, [0]), [1])

    def test_source_tags_ignore_case_and_unknown_ones_stay_out(self):
        def total(tag):
            mods = parse(RING + f"화염 저항 +20%\n냉기 저항 -10% ({tag})")["mods"]
            return next((m["roll"], m["minimum"]) for m in mods if m["id"].startswith("pseudo."))
        for tag in ("implicit", "Implicit", "IMPLICIT", "Fractured", "Crafted", "Desecrated", "Rune", "Enchant",
                    "고정", "분열된", "제작된"):
            self.assertEqual(total(tag), (10, 8), tag)
        self.assertEqual(total("미상"), (20, 16))

    def test_lines_from_different_sources_are_not_one_option(self):
        def idents(first, second):
            text = f"희귀도: 희귀\n시험\n의식 서판\n--------\n지도에 의식 제단 추가{first}\n잔여 사용 횟수 10회{second}"
            return [m["id"] for m in parse(text)["mods"]]
        for first in ("", " (implicit)", " (Implicit)", " (고정)"):
            self.assertEqual(idents(first, " (implicit)"), ["implicit.stat_3166002380"], first)
        for first in (" (룬)", " (미상)", " (explicit)", " (분열된)"):
            self.assertEqual(idents(first, " (implicit)"), [], first)
        self.assertEqual(idents(" (implicit)", ""), [])

    def test_contradicting_rarity_and_frame_are_left_out(self):
        gem = parse("희귀도: 젬\n가스 화살\n--------\n레벨: 15")
        level = {"baseType": "가스 화살", "properties": [shown("Level", "15")]}
        self.assertEqual(self.amounts(gem, [{**level, **extra} for extra in (
            {"rarity": "Rare"}, {"rarity": "Unique"}, {"rarity": "Gem"}, {}, {"frameType": 4})]), [3, 4, 5])

        ring = parse(RING + "아이템 레벨: 80")
        frames = [(3, "RunicRare"), (1, "RunicRare"), (4, "RunicRare"), (2, "Unique"), (2, "Rare"), (13, "RunicRare"),
                  (13, None), (99, "RunicRare")]
        self.assertEqual(self.amounts(ring, [{"baseType": "황금 반지", "rarity": "Rare", "frameType": frame, "frameTypeId": name}
                                             for frame, name in frames]), [5, 6, 7, 8])

    def test_uncut_gem_name_needs_a_gem_header(self):
        for rarity in ("마법", "희귀", "고유", "Magic", "Rare", "Unique"):
            with self.subTest(rarity=rarity), self.assertRaises(ValueError):
                parse(f"희귀도: {rarity}\n미가공 스킬 젬\n--------\n레벨: 15")
        for rarity in ("젬", "화폐", "일반"):
            self.assertTrue(parse(f"희귀도: {rarity}\n미가공 스킬 젬\n--------\n레벨: 15")["uncut"])
        self.assertEqual(parse("희귀도: 희귀\n미가공 스킬 젬\n황금 반지\n--------\n아이템 레벨: 80")["baseLabel"], "황금 반지")


if __name__ == "__main__":
    unittest.main()
