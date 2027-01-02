"""Options that share one Korean text across several trade IDs."""
from functools import lru_cache
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from price_check import economy, items, trade
from price_check.capture import _item

GLOVES = "아이템 종류: 장갑\n희귀\n시험 손길\n찢긴 장갑\n--------\n아이템 레벨: 81\n--------\n"


class VariantTests(unittest.TestCase):
    def test_local_and_global_ids_are_searched_together(self):
        item = items.parse(GLOVES + "공격 속도 12% 증가\n생명력 최대치 +120\n정확도 +300")
        self.assertEqual([m["label"] for m in item["mods"][:3]],
                         ["공격 속도 12% 증가", "생명력 최대치 +120", "정확도 +300"])
        self.assertEqual(item["selected"], [0, 1])
        self.assertNotIn("unread", item)
        for market in ("kakao", "global"):
            # Gloves only roll the global option. Without a class both stay possible.
            stats = json.loads(trade.query(item, [0, 1], market))["query"]["stats"]
            self.assertEqual(stats, [{"type": "and", "filters": [
                {"id": "explicit.stat_3299347043", "value": {"min": 96}},
                {"id": "explicit.stat_681332047", "value": {"min": 9}}][::-1]}])
            unknown = items.parse(GLOVES.partition("\n")[2] + "공격 속도 12% 증가\n생명력 최대치 +120")
            stats = json.loads(trade.query(unknown, [0, 1], market))["query"]["stats"]
            self.assertEqual(stats, [
                {"type": "and", "filters": [{"id": "explicit.stat_3299347043", "value": {"min": 96}}]},
                {"type": "count", "value": {"min": 1}, "filters": [
                    {"id": "explicit.stat_681332047", "value": {"min": 9}},
                    {"id": "explicit.stat_210067635", "value": {"min": 9}}]}])

    def test_item_class_decides_between_local_and_global(self):
        def search(text, item_class):
            item = items.parse(GLOVES.replace(GLOVES.partition("\n")[0], "아이템 종류: " + item_class) + text)
            self.assertNotIn("variants", item["mods"][0])
            return item, json.loads(trade.query(item, [0], "kakao"))["query"]["stats"][0]["filters"][0]["id"]
        item, ident = search("방어도 40% 증가", "장갑")
        self.assertEqual((ident, item["selected"]), ("explicit.stat_1062208444", []))
        # The comparison table still finds the option under the shared name.
        self.assertEqual(item["mods"][0]["id"], "explicit.stat_2866361420")
        self.assertEqual(search("방어도 40% 증가 (분열된)", "목걸이")[1], "fractured.stat_2866361420")
        self.assertEqual(search("공격 속도 12% 증가", "활")[1], "explicit.stat_210067635")
        self.assertEqual(search("정확도 +300", "화살통")[1], "explicit.stat_803737631")

    def test_defence_rolls_are_offered_but_not_preselected(self):
        item = items.parse(GLOVES + "방어도 40% 증가\n방어도 +30\n생명력 최대치 +120")
        self.assertEqual([m["label"] for m in item["mods"][:3]],
                         ["방어도 40% 증가", "방어도 +30", "생명력 최대치 +120"])
        self.assertEqual(item["selected"], [2])

    def test_unread_options_are_reported_without_fixed_properties(self):
        text = "요구 사항: 레벨 65\n알 수 없는 옵션 12% 증가\n생명력 최대치 +120\n(설명 4초)\n알 수 없는 옵션 3 (룬)"
        self.assertEqual(items.parse(GLOVES + text)["unread"], ["알 수 없는 옵션 12% 증가", "알 수 없는 옵션 3 (룬)"])
        # Without a class line a flask cannot be told apart from equipment.
        self.assertNotIn("unread", items.parse(GLOVES.partition("\n")[2] + text))

    def test_damaged_numbers_are_named_and_never_leave_a_partial_total(self):
        resists = "화염 저항 +10%\n냉기 저항 +20%\n"
        for damaged, shown in (("번개 저항 +12(5-?)%", None), ("번개 저항 +12% (5-?)", None),
                               ("번개 저항 +1.2345%", None), ("번개 저항 +9999999%", None),
                               ("번개 저항 +12(5-?)% (룬)", None)):
            # A known option is named even if the class line is missing.
            for header in (GLOVES, GLOVES.partition("\n")[2]):
                with self.subTest(damaged=damaged, header=header[:4]):
                    item = items.parse(header + resists + damaged)
                    self.assertEqual(item["unread"], [damaged])
                    self.assertEqual([m["label"] for m in item["mods"]], ["화염 저항 +10%", "냉기 저항 +20%", "아이템 레벨 81"])
        # Another total stays available, and a readable roll beside an odd range is kept.
        item = items.parse(GLOVES + resists + "힘 +12(5-?)")
        self.assertIn("총 원소 저항 +30%", [m["label"] for m in item["mods"]])
        item = items.parse(GLOVES + "힘 +10(20-5)")
        self.assertEqual((item["mods"][0]["roll"], "unread" in item), (10, False))
        # An unknown source is named, but was never part of a total.
        item = items.parse(GLOVES + "힘 +10 (미상)\n민첩 +5")
        self.assertEqual((item["unread"], item["mods"][1]["label"]), (["힘 +10 (미상)"], "총 능력치 +5"))

    def test_options_over_the_display_limits_are_counted(self):
        labels = [k[9:].replace("#", "10") for k in items.catalog()["mods"]
                  if k.startswith("explicit ") and k.count("#") == 1 and len(k) < 60][:40]
        for header in (GLOVES, GLOVES.partition("\n")[2]):
            item = items.parse(header + "\n".join(labels))
            shown = [m["label"] for m in item["mods"] if ".stat_" in m["id"]]
            self.assertEqual((len(shown), len(item["unread"])), (12, 8))
            self.assertEqual(len(shown) + item["unreadCount"], len(labels))
        fixed = [k for k, v in items.catalog("stat_flags.json").items()
                 if any("explicit" in kinds.split() for kinds in v.values()) and not any(c.isdigit() for c in k)][:10]
        item = items.parse(GLOVES + "\n".join(fixed))
        self.assertEqual([m["label"] for m in item["mods"] if m.get("flag")], fixed[:8])
        self.assertEqual((item["unread"], "unreadCount" in item), (fixed[8:], False))

    def test_two_sources_of_one_option_never_repeat_a_trade_id(self):
        item = items.parse(GLOVES + "힘 +10\n힘 +15 (훼손된)\n힘 +20 (제작된)")
        number = ".stat_4080418644"

        def search(selected):
            with patch.object(trade, "_listings") as listings:
                trade.price(item, "Standard", selected, "kakao")
            body, checks = listings.call_args.args[2], listings.call_args.args[10]
            filters = json.loads(body)["query"]["stats"][0]["filters"]
            self.assertEqual([f["id"] for f in filters], [searched for _, searched, _ in checks])
            return [(f["id"].removesuffix(number), f["value"]["min"]) for f in filters]
        self.assertEqual(search([0, 1, 2]), [("crafted", 16), ("desecrated", 12), ("explicit", 8)])
        self.assertEqual(search([1, 2]), [("crafted", 16), ("desecrated", 12)])
        # Alone, the explicit ID still finds the option from every source.
        for index, minimum in ((0, 8), (1, 12), (2, 16)):
            self.assertEqual(search([index]), [("explicit", minimum)])

    def test_fixed_option_accepts_only_one_as_its_minimum(self):
        item = items.parse(GLOVES + "동결될 수 없음 (분열된)")
        self.assertTrue(item["mods"][0]["flag"])
        rest = [m["minimum"] for m in item["mods"][1:]]
        with patch.object(trade, "_listings") as listings:
            for value in (.5, 1.0, 0, 2, True):
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, "수치"):
                    trade.price(item, "Standard", [0], "kakao", [value, *rest])
            listings.assert_not_called()
            trade.price(item, "Standard", [0], "kakao", [1, *rest])
            listings.assert_called_once()

    def test_listing_uses_the_captured_id_for_either_variant(self):
        labels = items.catalog("listing_stats.json")
        for number in ("681332047", "210067635"):
            mod = dict(domain="explicit", hash="stat.explicit.stat_" + number, description="공격 속도 15% 증가")
            self.assertEqual(trade._details({"explicitMods": [mod]}, labels),
                             {"explicit.stat_681332047": "공격 속도 15% 증가"})

    def test_item_rarity_and_reduced_charges_are_searchable(self):
        item = items.parse(GLOVES + "발견하는 아이템 희귀도 14% 증가\n플라스크 충전 소모량 12% 감소")
        self.assertEqual([m["id"] for m in item["mods"][:2]],
                         ["explicit.stat_3917489142", "explicit.stat_644456512"])
        self.assertEqual(item["selected"], [0, 1])

    def test_opposite_wording_is_never_searched_as_a_benefit(self):
        item = items.parse(GLOVES + "이동 속도 10% 증폭\n플레이어에게 적용되는 저주 효과 20% 증가")
        self.assertEqual([m["id"] for m in item["mods"]], ["type.ilvl"])
        self.assertEqual(len(item["unread"]), 2)

    def test_waystone_rewards_are_compared_instead_of_monster_affixes(self):
        item = items.parse("아이템 종류: 경로석\n아이템 희귀도: 희귀\n시험\n경로석 (15등급)\n--------\n"
                           "부활 횟수: 2 (증강)\n아이템 희귀도: +30% (증강)\n무리 규모: +14% (증강)\n"
                           "경로석 출현 확률: +60% (증강)\n--------\n아이템 레벨: 79\n--------\n몬스터의 생명력 25% 증폭")
        chosen = [item["mods"][i] for i in item["selected"]]
        self.assertEqual([(m["id"], m["minimum"]) for m in chosen], [("map.map_iir", 24), ("map.map_packsize", 11)])
        revives = next(i for i, m in enumerate(item["mods"]) if m["id"] == "map.map_revives")
        filters = json.loads(trade.query(item, [*item["selected"], revives], "kakao"))["query"]["filters"]
        self.assertEqual(filters["map_filters"]["filters"], {
            "map_iir": {"min": 24}, "map_packsize": {"min": 11}, "map_revives": {"min": 2}})
        listing = {"baseType": "경로석 (15등급)", "properties": [
            {"name": "[LimitedRespawn|부활 횟수]", "values": [["0", 1]]},
            {"name": "[Pack|무리 규모]", "values": [["+29%", 1]]}]}
        self.assertEqual(trade._details(listing, {}), {"map.map_packsize": "무리 규모 +29%"})

    def test_listing_reads_crafted_and_fractured_options_in_the_explicit_list(self):
        labels = items.catalog("listing_stats.json")
        def mod(kind, number, text):
            return dict(domain=kind, hash=f"stat.{kind}.stat_{number}", description=text)
        listing = {"explicitMods": [
            mod("fractured", "3372524247", "[Resistances|화염 저항] +15%"),
            mod("explicit", "3372524247", "[Resistances|화염 저항] +15%"),
            mod("crafted", "4220027924", "[Resistances|냉기 저항] +20%"),
            mod("desecrated", "1671376347", "[Resistances|번개 저항] +5%"),
            mod("explicit", "669069897", "물리 공격 피해의 6.27%를 마나로 흡수")]}
        details = trade._details(listing, labels)
        self.assertEqual(details["fractured.stat_3372524247"], "화염 저항 15% (분열)")
        self.assertIn("desecrated.stat_1671376347", details)
        self.assertEqual(details["explicit.stat_669069897"], "물리 공격 피해의 6.27%를 마나로 흡수")
        self.assertIn("+55%", details["pseudo.pseudo_total_elemental_resistance"])
        # An unknown source must not be read as an ordinary option.
        other = {"explicitMods": [mod("scourge", "3372524247", "[Resistances|화염 저항] +15%")]}
        self.assertEqual(trade._details(other, labels), {})

    def test_every_searchable_option_can_be_read_on_a_listing(self):
        labels = items.catalog("listing_stats.json")
        keys = [*((k, [n]) for k, n in items.catalog()["mods"].items()), *items.stat_variants().items()]
        for key, ids in keys:
            for number in ids:
                self.assertIn(key.partition(" ")[0], labels[number.removeprefix("-").replace("~", "|")][2], key)

    def test_reductions_are_searched_as_negative_maximums(self):
        item = items.parse("아이템 종류: 장화\n아이템 희귀도: 희귀\n시험\n" + next(
            k for k in items.catalog()["ITEM"] if k.endswith(" 장화")) + "\n--------\n아이템 레벨: 80\n--------\n"
            "디버프의 감속 효력 30% 감소\n이동 속도 30% 증가")
        slow = item["mods"][0]
        self.assertEqual((slow["id"], slow["roll"], slow["minimum"]), ("explicit.stat_924253255", 30, 24))
        self.assertEqual(item["selected"], [1])
        stats = json.loads(trade.query(item, [0, 1], "kakao", [25, 30, 80]))["query"]["stats"][0]["filters"]
        self.assertEqual([f["value"] for f in stats], [{"max": -25}, {"min": 30}])
        labels = items.catalog("listing_stats.json")
        def detail(text):
            mod = dict(domain="explicit", hash="stat.explicit.stat_924253255", description=text)
            return trade._details({"explicitMods": [mod]}, labels)
        self.assertEqual(detail("[Debuff|디버프]의 [Slow|감속] 효력 30% 감소"),
                         {"explicit.stat_924253255": "디버프의 감속 효력 30% 감소"})
        self.assertEqual(detail("디버프의 감속 효력 30% 증가"), {})

    def test_fixed_charm_effect_is_not_an_option(self):
        item = items.parse("아이템 종류: 호신부\n아이템 희귀도: 마법\n임상의의 황금 호신부 - 풍부\n--------\n"
                           "퀄리티: +6% (augmented)\n1.40초 지속 (augmented)\n사용 시 충전 125 중 80 소모\n현재 충전량: 0\n"
                           "발견하는 아이템 희귀도 15% 증가\n--------\n요구 사항:\n레벨: 50\n--------\n아이템 레벨: 80\n--------\n"
                           "희귀 또는 고유 적 처치 시 사용됨 (implicit)\n--------\n지속시간 33% 증가\n충전 최대치 57% 증가")
        self.assertEqual([item["mods"][i]["label"] for i in item["selected"]], ["지속시간 33% 증가", "충전 최대치 57% 증가"])
        self.assertFalse(any("희귀도" in m["label"] for m in item["mods"]))

    def test_option_printed_over_two_lines(self):
        item = items.parse("아이템 희귀도: 희귀\n시험\n의식 서판\n--------\n아이템 레벨: 80\n--------\n"
                           "지도에 의식 제단 추가 (implicit)\n잔여 사용 횟수 10회 (implicit)\n--------\n지도에서 발견하는 골드 34% 증가")
        self.assertEqual([m["id"] for m in item["mods"][:2]], ["implicit.stat_3166002380", "explicit.stat_1133965702"])
        self.assertEqual(item["mods"][0]["label"], "지도에 의식 제단 추가 잔여 사용 횟수 10회 (고정)")

    def test_relic_options_use_their_own_trade_ids(self):
        item = items.parse("아이템 희귀도: 마법\n자극하는 융단 유물 - 청춘\n--------\n유물\n--------\n아이템 레벨: 82\n--------\n"
                           "명예 회복량 24% 증가\n방어도, 회피, 에너지 보호막 56% 증가")
        self.assertEqual([m["id"] for m in item["mods"][:2]], ["sanctum.stat_1583320325", "sanctum.stat_1016362888"])
        self.assertEqual(item["selected"], [0, 1])
        mod = dict(domain="sanctum", hash="stat.sanctum.stat_1583320325", description="[Honour|명예] 회복량 24% 증가")
        self.assertEqual(trade._details({"explicitMods": [mod]}, items.catalog("listing_stats.json")),
                         {"sanctum.stat_1583320325": "명예 회복량 24% 증가"})

    def test_legacies_and_wombgifts_have_listings(self):
        for name in ("생명의 가지의 유산", "비조마의 영혼 핵", "화려한 생명의 결실", "특이한 주화"):
            item = items.parse(f"아이템 희귀도: 화폐\n{name}\n--------\n중첩 개수: 1/10")
            self.assertEqual(economy._resolve(item["label"], korean=True), ("TradeOnly", name))

    def test_stash_stack_can_exceed_one_full_stack(self):
        item = items.parse("아이템 희귀도: 화폐\n그림자의 부름\n--------\n중첩 개수: 61/5")
        self.assertEqual((item["stack"], item["maxStack"]), (61, 5))

    def test_trial_key_is_compared_from_its_area_level(self):
        item = items.parse("아이템 희귀도: 화폐\n진 바리야\n--------\n지역 레벨: 72\n시련 수: 3\n--------\n아이템 레벨: 72")
        with patch("price_check.trade._listings") as listings:
            trade.price(item, "Standard", [], "kakao")
            body = json.loads(listings.call_args.args[2])["query"]
        self.assertEqual(body["type"], "진 바리야")
        self.assertEqual(body["filters"], {"misc_filters": {"filters": {"area_level": {"min": 72}}}})

    def share_name_tables(self):
        # Repeated lookups share one parsed copy instead of reading the files again.
        self.enterContext(patch.object(items, "catalog", lru_cache(items.catalog)))
        self.enterContext(patch.object(economy, "json", Mock(loads=lru_cache(json.loads))))
        read = lru_cache(Path.read_text)
        self.enterContext(patch.object(Path, "read_text", lambda path, **options: read(path, **options)))

    def test_area_level_survives_english_names_and_number_forms(self):
        self.share_name_tables()
        names = {"진 바리야": "Djinn Barya", "새겨진 결전": "Inscribed Ultimatum"}
        for ko, en in names.items():
            for name in (ko, en):
                for rarity in ("아이템 희귀도: 화폐", "Rarity: Currency", "Rarity: Normal"):
                    for rows in ("Area Level: 72", "지역 레벨: 72", "지역 레벨： ７２", "지역 레벨: 72 (증강)",
                                 "지역 레벨: 72\n--------\n지역 레벨: 72", "Area Level: 72\n지역 레벨: ７２"):
                        item = items.parse(_item(f"{rarity}\n{name}\n--------\n{rows}".encode()))
                        for market, kind in (("kakao", ko), ("global", en)):
                            with self.subTest(name=name, rarity=rarity, rows=rows, market=market), \
                                    patch("price_check.trade._listings") as listings:
                                trade.price(item, "Standard", [], market)
                                query = json.loads(listings.call_args.args[2])["query"]
                                self.assertEqual(query["type"], kind)
                                self.assertEqual(query["filters"], {"misc_filters": {"filters": {"area_level": {"min": 72}}}})

    def test_unclear_area_level_stops_instead_of_searching_every_level(self):
        for name in ("진 바리야", "Djinn Barya", "새겨진 결전", "Inscribed Ultimatum"):
            for rows in ("지역 레벨: 72\n지역 레벨: 80", "Area Level: 72\n지역 레벨: 80", "지역 레벨: 0",
                         "지역 레벨: 101", "지역 레벨: 7x", "지역 레벨:", "지역 레벨: 72\n지역 레벨: ?"):
                with self.subTest(name=name, rows=rows), self.assertRaisesRegex(ValueError, "지역 레벨.*다시 복사"):
                    items.parse(f"Rarity: Currency\n{name}\n--------\n{rows}")
            self.assertNotIn("areaLevel", items.parse(f"Rarity: Currency\n{name}\n--------\n"))

    def test_official_only_button_matches_the_estimate_for_every_known_name(self):
        self.share_name_tables()
        pairs = {**items.catalog()["ITEM"], **items.catalog("trade_materials.json")}
        checked = 0
        for name in dict.fromkeys((*pairs, *pairs.values())):
            for rarity in ("화폐", "Normal"):
                try:
                    item = items.parse(f"{rarity}\n{name}\n--------\nStack Size: 1")
                    resolved = economy._resolve(item["label"])
                except ValueError:
                    continue  # Gems and the two runes sharing one Korean name.
                if item["rarity"] != "Currency" or not resolved:
                    continue
                checked += 1
                with self.subTest(name=name, rarity=rarity):
                    self.assertEqual(item.get("officialOnly", False), resolved[0] == "TradeOnly")
        self.assertGreater(checked, 1000)

    def test_repeated_fixed_option_is_one_condition(self):
        text = "희귀\n시험\n황금 반지\n--------\n아이템 레벨: 80\n--------\n"
        item = items.parse(text + "200%의 방어도로 방어\n200%의 방어도로 방어")
        flags = [m for m in item["mods"] if m.get("flag")]
        self.assertEqual([m["id"] for m in flags], ["explicit.stat_3387008487"])
        self.assertNotIn("unread", item)
        query = json.loads(trade.query(item, list(range(len(item["mods"]))), "global"))["query"]
        self.assertEqual([f["id"] for s in query["stats"] for f in s["filters"]], ["explicit.stat_3387008487"])
        # Different sources stay separate. Whether their values add up is not known.
        item = items.parse(text + "화염 저항 +20%\n화염 저항 +40% (제작된)")
        self.assertEqual([m["roll"] for m in item["mods"] if "화염" in m["label"]], [20, 40])

    def test_magic_suffix_is_not_taken_as_the_base(self):
        item = items.parse("아이템 희귀도: 마법\n풍성한 환영 서판 - 복제된 영토\n--------\n아이템 레벨: 80")
        self.assertEqual(item["baseLabel"], "환영 서판")

    def test_runic_unique_listing_is_accepted(self):
        gear = ("룬숙련 철 흉갑", "Unique", "에디른의 엄니", False, False, None, (), (), None)
        item = {"name": "에디른의 엄니", "typeLine": "룬숙련 철 흉갑", "baseType": "룬숙련 철 흉갑", "rarity": "Unique",
                "frameType": 14, "league": "Standard"}
        entry = {"id": "a", "listing": {"price": {"amount": 2, "currency": "divine"}}, "item": item}
        self.assertEqual(len(trade._offers([entry], {"a": None}, {"Standard"}, gear=gear)), 1)
        for rarity, frame, name in (("Rare", 13, "RunicRare"), ("Magic", 12, "RunicMagic")):
            item.update(rarity=rarity, frameType=frame, frameTypeId=name)
            gear = ("룬숙련 철 흉갑", rarity, None, False, False, None, (), (), None)
            self.assertEqual(len(trade._offers([entry], {"a": None}, {"Standard"}, gear=gear)), 1)
        item["frameTypeId"] = "Rare"
        with self.assertRaises(ValueError):
            trade._offers([entry], {"a": None}, {"Standard"}, gear=gear)

    def test_search_stays_within_the_trade_sites_complexity(self):
        mods = [{"id": f"explicit.stat_{n}", "label": "x", "minimum": 1, "roll": 2} for n in range(12)]
        item = {"rarity": "Rare", "baseLabel": "황금 반지", "base": "Gold Ring", "label": "x", "corrupted": False, "mods": mods}

        def search(count, **changes):
            return json.loads(trade.query({**item, **changes}, list(range(count)), "kakao"))["query"]
        # The site accepted nine options on a plain rare item and refused ten.
        self.assertEqual(trade._complexity(search(9)), 15)
        self.assertIn("identified", search(9)["filters"]["misc_filters"]["filters"])
        # An option already excludes unidentified items, which makes room for one more.
        self.assertEqual(search(10)["filters"]["misc_filters"]["filters"], {"corrupted": {"option": "false"}})
        with self.assertRaisesRegex(ValueError, "2개 이상 해제"):
            search(12)
        broader = json.loads(trade.query(item, list(range(11)), "kakao", broader=True))["query"]
        self.assertEqual(list(broader["filters"]), ["type_filters"])
        either = [{**mods[0], "variants": ["explicit.stat_98"]}, {**mods[1], "variants": ["explicit.stat_99"]}, *mods[2:]]
        self.assertEqual(trade._complexity(search(3, mods=either)), 15)
        self.assertIsNone(trade.most_options({**item, "mods": mods[:10]}, "kakao"))
        mixed = [{**mods[0], "id": "pseudo.total"}, *mods[1:]]
        self.assertEqual(trade.most_options({**item, "mods": mixed}, "kakao"), list(range(1, 11)))
        totals = [{**m, "id": "pseudo." + m["id"]} for m in mods]
        with self.assertRaisesRegex(ValueError, "1개 이상 해제"):
            search(10, mods=totals)

    def test_options_without_a_number_can_be_searched(self):
        text = GLOVES + "생명력 최대치 +120\n동결될 수 없음 (분열된)\n할당 멀티태스킹 (향상)\n연쇄 공격 1회 추가 (훼손된)\n연쇄 (고정)"
        item = items.parse(text)
        flags = [m for m in item["mods"] if m.get("flag")]
        self.assertEqual([(m["id"], m["label"]) for m in flags], [
            ("fractured.stat_876831634", "동결될 수 없음 (분열)"), ("enchant.stat_2954116742|8810", "할당 멀티태스킹 (향상)")])
        index = item["mods"].index(flags[1])
        self.assertEqual((item["selected"], flags[1]["roll"]), ([0], 1))
        stats = json.loads(trade.query(item, [index], "kakao"))["query"]["stats"]
        self.assertEqual(stats[0]["filters"], [{"id": "enchant.stat_2954116742|8810", "value": {"min": 1}}])
        # The text for one extra strike is a roll of one.
        strike = next(m for m in item["mods"] if m["id"] == "desecrated.stat_3868118796")
        self.assertEqual((strike["roll"], "flag" in strike, "unread" in item), (1, False, False))
        listing = {"rarity": "Rare", "enchantMods": [
            {"domain": "enchant", "hash": "stat.enchant.stat_2954116742|8810", "description": "할당 [cooldowns15|멀티태스킹]"}]}
        labels, table = items.catalog("listing_stats.json"), items.catalog("stat_flags.json")
        self.assertEqual(trade._details(listing, labels, flags=table), {"enchant.stat_2954116742|8810": "할당 멀티태스킹 (향상)"})
        listing["enchantMods"][0]["hash"] = "stat.enchant.stat_2954116742|8811"
        self.assertEqual(trade._details(listing, labels, flags=table), {})

    def test_desecrated_and_crafted_options_are_compared_with_every_source(self):
        item = items.parse(GLOVES + "생명력 최대치 +120 (훼손된)\n마나 최대치 +80 (제작된)\n화염 저항 +30% (분열된)")
        self.assertEqual([m["id"].partition(".")[0] for m in item["mods"][:3]], ["desecrated", "crafted", "fractured"])
        stats = json.loads(trade.query(item, [0, 1, 2], "kakao"))["query"]["stats"][0]["filters"]
        self.assertEqual([f["id"].partition(".")[0] for f in stats], ["explicit", "explicit", "fractured"])
        listing = {"explicitMods": [dict(domain="explicit", hash="stat.explicit.stat_3299347043", description="생명력 최대치 +130")]}
        details = trade._details(listing, items.catalog("listing_stats.json"), priority=("desecrated.stat_3299347043",))
        self.assertEqual(details, {"desecrated.stat_3299347043": "생명력 최대치 130"})

    def test_fixed_number_with_its_own_id_is_not_a_roll(self):
        item = items.parse(GLOVES + "치명타 피해 보너스 250%\n생명력 최대치 +120")
        self.assertEqual([(m["id"], m.get("flag")) for m in item["mods"] if "보너스" in m["label"]],
                         [("explicit.stat_2516303866", True)])

    def test_swapped_listing_ids_are_matched_by_their_text(self):
        def mod(number, text, domain="fractured"):
            return dict(domain=domain, hash=f"stat.{domain}.stat_{number}", description=text, mods=[{"tier": "S1"}])
        labels = items.catalog("listing_stats.json")
        swapped = [mod("2039822488", "카오스 저항 +20%"), mod("2923486259", "최대 퀄리티 +15%")]
        self.assertEqual(trade._details({"explicitMods": swapped}, labels), {
            "fractured.stat_2923486259": "카오스 저항 20% (분열)", "fractured.stat_2039822488": "최대 퀄리티 15% (분열)",
            "pseudo.pseudo_total_chaos_resistance": "총 카오스 저항 +20% (확인분)"})
        # An ID from another source is not evidence.
        swapped[1] = mod("2923486259", "최대 퀄리티 +15%", "crafted")
        self.assertEqual(trade._details({"explicitMods": swapped}, labels), {})

    def test_mirrored_listing_is_accepted(self):
        gear = ("황금 반지", "Rare", None, False, False, None, (), ("mirrored",), None)
        item = {"baseType": "황금 반지", "typeLine": "황금 반지", "rarity": "Rare", "frameType": 2, "duplicated": True}
        entry = {"id": "a", "listing": {"price": {"amount": 2, "currency": "divine"}}, "item": item}
        row = trade._offers([entry], {"a": None}, {"Standard"}, gear=gear)[0][0]
        self.assertIs(row["mirrored"], True)
        del item["duplicated"]
        with self.assertRaisesRegex(ValueError, "복제"):
            trade._offers([entry], {"a": None}, {"Standard"}, gear=gear)

    def test_gem_with_two_english_names_is_searched_in_korean_only(self):
        gem = items.parse("아이템 희귀도: 젬\n고정\n--------\n레벨: 1")
        self.assertEqual(json.loads(trade.query(gem, [], "kakao"))["query"]["type"], "고정")
        with self.assertRaisesRegex(ValueError, "카카오 거래소"):
            trade.query(gem, [], "global")

    def test_every_variant_is_an_unambiguous_list_of_ids(self):
        known = items.catalog()["mods"]
        for key, ids in items.stat_variants().items():
            self.assertNotIn(key, known)
            self.assertTrue(ids)
            self.assertEqual(len(ids), len(set(ids)))
            self.assertTrue(all(i.removeprefix("-").replace("~", "", 1).isdigit() for i in ids))
