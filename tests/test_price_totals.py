import json
import unittest

from price_check import items, trade

RING = "희귀\n테스트 반지\n황금 반지\n--------\n"


class TotalTests(unittest.TestCase):
    def test_advanced_headers_preserve_both_cold_resistance_sources(self):
        for implicit, explicit in (("고정 속성 부여", "접미어 속성 부여"), ("Implicit Modifier", "Suffix Modifier")):
            item = items.parse(RING + f'{{ {implicit} — 냉기, 저항 }}\n\n냉기 저항 +29(20-30)%\n'
                               f'{{ {explicit} "Frozen" (Tier: 3) }}\n냉기 저항 +26(21-30)%')
            self.assertEqual(item["selected"], [1])
            self.assertEqual([m["roll"] for m in item["mods"]], [29, 26, 55])
            for market in ("global", "kakao"):
                q = json.loads(trade.query(item, [0, 1], market))["query"]
                self.assertEqual([f["id"] for f in q["stats"][0]["filters"]],
                                 ["implicit.stat_4220027924", "explicit.stat_4220027924"])

    def test_conflicting_rolls_are_left_out_and_named(self):
        gloves = "아이템 종류: 장갑\n" + RING.replace("황금 반지", "찢긴 장갑")
        item = items.parse(gloves + "화염 저항 +12%\n화염 저항 +30%\n냉기 저항 +20%\n힘 +8 (룬)\n힘 +9 (룬)")
        self.assertEqual(item["unread"], ["화염 저항 +12%", "화염 저항 +30%", "힘 +8 (룬)", "힘 +9 (룬)"])
        self.assertEqual([m["label"] for m in item["mods"] if "저항" in m["label"] or "힘" in m["label"]], ["냉기 저항 +20%"])
        # The same option printed twice is not a conflict.
        self.assertNotIn("unread", items.parse(gloves + "화염 저항 +12%\n화염 저항 +12%\n냉기 저항 +20%"))

    def test_header_applies_once_and_suffix_wins(self):
        item = items.parse(RING + "{ Implicit Modifier }\n힘 +8 (룬)\n힘 +10\n"
                          "{ 고정 속성 부여 }\n--------\n민첩 +12\n"
                          "{ Implicit Modifier }\n읽지 못한 옵션\n지능 +14")
        self.assertEqual([m["label"] for m in item["mods"]],
                         ["힘 +8 (룬)", "힘 +10", "민첩 +12", "지능 +14", "총 능력치 +44"])
        self.assertEqual(item["selected"], [1, 2])

    def test_unique_ranges_are_display_only_and_require_unambiguous_bounds(self):
        unique = "고유\n성벽 랩터\n팽팽한 석궁\n--------\n"
        item = items.parse(unique + "{ 고유 속성 부여 }\n에너지 보호막 56(50-70)% 증가\n"
                           "화염 피해 10(5-10)~20(15-20) 추가\n냉기 저항 +26% (+20%~+30%)\n힘 +30(30-30)")
        self.assertEqual([m.get("range") for m in item["mods"][:4]], ["50–70", "5–10 / 15–20", "20–30", None])
        self.assertEqual(item["selected"], [])
        self.assertEqual(item["mods"][0]["label"], "에너지 보호막 56% 증가")
        self.assertEqual(item["mods"][0]["roll"], 56)
        self.assertEqual(items.parse(unique + "힘 +999999(999998-1000000)")["mods"][0]["range"],
                         "999998–1000000")
        for text in ("힘 +20(30-40)", "힘 +20(30-10)", "힘 +20(10-30)\n힘 +20(10-40)",
                     "화염 피해 10(5-10)~20 추가"):
            self.assertNotIn("range", items.parse(unique + text)["mods"][0], text)

    def test_independent_rolls_are_not_automatically_selected_as_a_damage_range(self):
        item = items.parse(RING + "함성이 위세를 50 이상 계산하면 2초 동안 적검단의 흉포함 획득\n힘 +20")
        self.assertIn("평균 기준",item["mods"][0]["label"])
        self.assertEqual(item["selected"], [1])

    def test_thousandth_steps_do_not_round_a_search_value_to_zero_or_to_the_full_roll(self):
        for line, lower in [("1초마다 생명력 0.005 재생", .004), ("초당 공격 횟수: 1.155", .924)]:
            mod = items.parse(RING + line)["mods"][0]
            self.assertEqual((mod["minimum"],mod["step"]), (lower,.001))
        self.assertFalse(items.parse(RING + "1초마다 생명력 0.0001 재생")["mods"])

    def test_whole_decimal_roll_keeps_its_display_precision(self):
        for value, step, lower in (("1.0", .1, .8), ("2.00", .01, 1.6), ("0.5", .01, .4)):
            item = items.parse(RING + f"1초마다 생명력 {value} 재생")
            self.assertEqual(item["mods"][0]["step"], step)
            q = json.loads(trade.query(item, [0], "kakao"))["query"]
            self.assertEqual(q["stats"][0]["filters"][0]["value"], {"min": lower})

    def test_same_stat_different_sources_have_distinct_labels_and_filters(self):
        item = items.parse(RING + "화염 저항 +12%\n화염 저항 +12% (고정)\n화염 저항 +12% (rune)")
        self.assertEqual([m["label"] for m in item["mods"]],
                         ["화염 저항 +12%", "화염 저항 +12% (고정)", "화염 저항 +12% (룬)", "총 원소 저항 +36%"])
        query = json.loads(trade.query(item, [1, 2], "kakao"))["query"]
        self.assertEqual([m["id"] for m in query["stats"][0]["filters"]],
                         ["implicit.stat_3372524247", "rune.stat_3372524247"])
        self.assertEqual(item["selected"], [0])

    def test_totals_are_optional_and_use_full_rolls_before_rounding(self):
        item = items.parse(RING + """화염 저항 +26(24-29)%
냉기 및 번개 저항 +12%
화염 및 카오스 저항 +10%
모든 원소 저항 +6% (고정)
화염 저항 +12% (룬)
힘 +23
힘 및 지능 +14
민첩 +5 (분열)
모든 능력치 +4 (고정)""")
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual(item["mods"][0]["roll"], 26)
        self.assertEqual(item["mods"][-3:], [
            dict(id="pseudo.pseudo_total_elemental_resistance", label="총 원소 저항 +90%", roll=90, minimum=72),
            dict(id="pseudo.pseudo_total_attributes", label="총 능력치 +68", roll=68, minimum=54),
            dict(id="pseudo.pseudo_total_chaos_resistance", label="총 카오스 저항 +10%", roll=10, minimum=8)])
        for market in ("global", "kakao"):
            q = json.loads(trade.query(item, [0, 9, 10], market))["query"]
            self.assertEqual(q["stats"][0]["filters"], [
                {"id": "explicit.stat_3372524247", "value": {"min": 20}},
                {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 72}},
                {"id": "pseudo.pseudo_total_attributes", "value": {"min": 54}}])

    def test_all_attributes_are_searchable_by_either_id_and_counted_in_the_total(self):
        for suffix in ("", " (룬)", " (분열된)"):
            item = items.parse(RING + "모든 능력치 +11" + suffix)
            self.assertEqual(item["selected"], [0] if not suffix else [])
            self.assertEqual(item["mods"][0]["label"], "모든 능력치 +11" + suffix.replace("분열된", "분열"))
            self.assertEqual(len(item["mods"][0]["variants"]), 1)
            self.assertEqual(item["mods"][1:], [
                dict(id="pseudo.pseudo_total_attributes", label="총 능력치 +33", roll=33, minimum=26)])

    def test_conditional_stats_percentages_maxima_and_notes_do_not_count(self):
        item = items.parse(RING + """낮은 생명력 상태일 때 화염 저항 +30%
소환수 모든 원소 저항 +10%
번개 저항 최대치 +1%
카오스 저항 +30%
채운 홈 하나당 모든 능력치 +4
힘 10% 증가
지능 요구사항 +30
--------
메모: 힘 +100
모든 능력치 +30
냉기 저항 +25%""")
        self.assertEqual([m["label"] for m in item["mods"] if m["id"].startswith("pseudo.")],
                         ["총 카오스 저항 +30%"])

    def test_chaos_total_handles_penalties_without_counting_minion_or_max_resistance(self):
        item = items.parse(RING + "카오스 저항 +16%\n카오스 저항 -6% (룬)\n소환수의 카오스 저항 +25%\n카오스 저항 최대치 +1%")
        self.assertEqual(item["mods"][-1]["label"],"총 카오스 저항 +10%")
        q = json.loads(trade.query(item,[len(item["mods"])-1],"global"))["query"]
        self.assertEqual(q["stats"][0]["filters"],[{"id":"pseudo.pseudo_total_chaos_resistance","value":{"min":8}}])

    def test_separated_signs_and_percent_symbols_do_not_hide_stat_penalties(self):
        item = items.parse(RING + "화염 저항 + 40 %\n냉기 저항 −\u202f5％\n번개 저항 −10 % (고정)\n"
                                  "힘 ＋ 28\n민첩 - 12\n지능 + -6")
        self.assertEqual([m["roll"] for m in item["mods"]], [40, 28, 25, 16])
        self.assertEqual(item["selected"], [0, 1])
        q = json.loads(trade.query(item, [2, 3], "kakao"))["query"]
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 20}},
            {"id": "pseudo.pseudo_total_attributes", "value": {"min": 12}}])

    def test_unicode_penalties_are_deducted_before_total_search(self):
        item = items.parse(RING + "화염 저항 ＋33％\n냉기 저항 −10(−15~−5)%\n힘 +30\n민첩 －12\n지능 ＋−8")
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual([m["roll"] for m in item["mods"]], [33, 30, 23, 18])
        q = json.loads(trade.query(item, [2, 3], "global"))["query"]
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 18}},
            {"id": "pseudo.pseudo_total_attributes", "value": {"min": 14}}])
        self.assertEqual(items.parse(RING + "힘 ＋4\n지능 −5")["selected"], [0])
        self.assertEqual(len(items.parse(RING + "힘 ＋4\n지능 −5")["mods"]), 1)

    def test_conflicting_rolls_do_not_choose_the_first_or_last_price_filter(self):
        for first, second in [(80, 120), (120, 80)]:
            item = items.parse(RING + f"생명력 최대치 +{first}\n생명력 최대치 +{second}\n생명력 최대치 +{first}\n힘 +30")
            self.assertEqual([m["label"] for m in item["mods"]], ["힘 +30", "총 능력치 +30"])
            self.assertEqual(item["selected"], [0])
            q = json.loads(trade.query(item, item["selected"], "kakao"))["query"]
            self.assertEqual(q["stats"][0]["filters"], [{"id": "explicit.stat_4080418644", "value": {"min": 24}}])

    def test_conflict_suppresses_only_the_affected_total(self):
        for first, second in [("+20", "-5"), ("-5", "+20")]:
            item = items.parse(RING + f"냉기 저항 +15%\n화염 저항 {first}% (룬)\n화염 저항 {second}% (rune)\n힘 +30")
            self.assertEqual([m["label"] for m in item["mods"]], ["냉기 저항 +15%", "힘 +30", "총 능력치 +30"])
            item = items.parse(RING + f"냉기 저항 +15%\n모든 능력치 {first}\n모든 능력치 {second}\n힘 +30")
            self.assertEqual([m["label"] for m in item["mods"]], ["냉기 저항 +15%", "힘 +30", "총 원소 저항 +15%"])

    def test_identical_rolls_keep_finer_step_regardless_of_line_order(self):
        for first, second in (("1", "1.00"), ("1.00", "1")):
            item = items.parse(RING + f"1초마다 생명력 {first} 재생\n1초마다 생명력 {second} 재생")
            self.assertEqual(len(item["mods"]), 1)
            self.assertEqual(item["mods"][0]["step"], .01)
            self.assertEqual(item["mods"][0]["minimum"], .8)

    def test_signed_values_and_repeated_stat(self):
        item = items.parse(RING + "화염 저항 +33%\n화염 저항 +33%\n냉기 저항 -10%\n지능 -12")
        self.assertEqual([m["roll"] for m in item["mods"]], [33, 23])

    def test_unscalable_value_suffix_preserves_fractured_stat(self):
        item = items.parse(RING + "힘 +10 (분열된) — 변경이 불가능한 값")
        self.assertEqual([m["id"] for m in item["mods"]],
                         ["fractured.stat_4080418644", "pseudo.pseudo_total_attributes"])
        self.assertEqual(item["mods"][-1]["roll"], 10)

    def test_grouped_affix_rolls_preserve_ranges_and_signs(self):
        item = items.parse(RING + "생명력 최대치 +1\u202f234(1,200-1,250)\n화염 피해 500~1,100 추가\n마나 최대치 +1,23")
        self.assertEqual([m["roll"] for m in item["mods"]], [1234, 800])
        self.assertEqual(item["selected"], [0, 1])

    def test_added_damage_recognizes_range_separators_and_rejects_reversed_values(self):
        for sep in ("~", "-", " – ", " ～ "):
            item = items.parse(RING + f"공격 시 번개 피해 1,010{sep}2,000 추가")
            self.assertEqual(item["selected"], [0])
            self.assertEqual(item["mods"][0]["roll"], 1505)
            for market in ("kakao", "global"):
                q = json.loads(trade.query(item, [0], market))["query"]
                self.assertEqual(q["stats"][0]["filters"],
                                 [{"id": "explicit.stat_1754445556", "value": {"min": 1204}}])
        for label in ("화염 피해 99~1 추가", "화염 피해 99-1 추가", "화염 피해 5--10 추가"):
            self.assertEqual(items.parse(RING + label)["mods"], [])
        item = items.parse(RING + "화염 피해 30~10 추가\n화염 피해 10-20 추가")
        self.assertEqual([m["roll"] for m in item["mods"]], [15])

    def test_percent_damage_ranges_reject_reversed_endpoints_without_reordering_other_stats(self):
        for template, ident in (
            ("생명력 최대치의 {}와 동일한 물리 가시 피해 획득", "explicit.stat_2163764037"),
            ("이 무기로 공격 시 마나 최대치의 {}와 동일한 냉기 피해 추가", "explicit.stat_566086661"),
        ):
            for sep in ("-", " – ", "～"):
                with self.subTest(template=template, sep=sep):
                    invalid = items.parse(RING + template.format(f"9%{sep}3%"))
                    self.assertEqual(invalid["mods"], [])
                    item = items.parse(RING + template.format(f"3%{sep}9%"))
                    self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [(ident, 6)])
        literal = items.parse(RING + "명중당하면 다시 명중당할 때까지 이동 속도가 0%-21% 중 무작위로 증가")
        self.assertEqual([(m["id"], m["roll"]) for m in literal["mods"]], [("explicit.stat_796381300", 21)])
        # An independent pair of roll values does not describe a range.
        item = items.parse(RING + "5초마다 번갈아 적용: 방어도 30% 증가 회피 10% 증가")
        self.assertEqual(len(item["mods"]), 1)

    def test_spaced_advanced_roll_annotations_preserve_tags_and_penalties(self):
        item = items.parse(RING + "화염 저항 ＋28（25 ～ 30）％ （고정）\n냉기 저항 −10 (−15 – −5)%\n"
                           "생명력 최대치 +95 (90 - 99)\n1초마다 생명력 1.5(1.1 - 1.7) 재생\n"
                           "화염 피해 10 (5-10)~20 (15-20) 추가")
        self.assertEqual([m["roll"] for m in item["mods"]], [28, 95, 1.5, 15, 18])
        self.assertEqual(item["selected"], [1, 2])
        self.assertEqual(item["mods"][0]["label"], "화염 저항 +28% (고정)")
        self.assertEqual(item["mods"][2]["step"], .1)
        for annotation in ("(25 - ?)", "(시전 중)", "(25-30 추가)", "(25)"):
            self.assertEqual(items.parse(RING + "화염 저항 +28% " + annotation)["mods"], [])
        self.assertEqual(items.parse(RING + "화염 저항 +28% (25 - 30)")["mods"][0]["roll"], 28)

    def test_signed_ranges_do_not_hide_penalties_or_change_rolls(self):
        item = items.parse(RING + "화염 저항 +33(+31–+35)% (고정)  \n냉기 저항 -10(-15~-5)%\n"
                           "민첩 +11\n힘 -3(-7--1)\n지능 +-6\n공격 시 번개 피해 #~12 추가")
        self.assertEqual([m["roll"] for m in item["mods"]], [33, 11, 23, 8])
        self.assertEqual(item["mods"][0]["id"], "implicit.stat_3372524247")

    def test_percent_after_spaced_bounds_keeps_both_bonuses_and_penalties(self):
        item = items.parse(RING + "화염 저항 ＋40 （35～45）\u202f％ （고정）\n냉기 저항 −12 （−15～−10） %")
        self.assertEqual([m["roll"] for m in item["mods"]], [40, 28])
        self.assertEqual(item["mods"][0]["range"], "35–45")
        for market in ("global", "kakao"):
            query = json.loads(trade.query(item, [0, 1], market))["query"]
            self.assertEqual(query["stats"][0]["filters"], [
                {"id": "implicit.stat_3372524247", "value": {"min": 32}},
                {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 22}}])

    def test_roll_bounds_follow_the_variable_and_preserve_a_displayed_minus(self):
        line = "기본 에너지 보호막 재충전 지연 −0.5(−0.7~−0.3)초"
        item = items.parse(RING + line + "\n1초마다 생명력 2(1-3) 재생")
        self.assertEqual([m["range"] for m in item["mods"]], ["-0.7–-0.3", "1–3"])
        self.assertEqual(item["mods"][0]["minimum"], .4)
        misplaced = items.parse(RING + "1(1-3)초마다 생명력 2 재생")
        self.assertNotIn("range", misplaced["mods"][0])
        self.assertEqual(misplaced["mods"][0]["roll"], 2)

    def test_padded_source_tags_preserve_penalties_and_filter_identity(self):
        item = items.parse(RING + "화염 저항 +40% （\u00a0rune ）\n냉기 저항 -10% ( 고정 )\n힘 +8 ( 알 수 없음 )")
        self.assertEqual([m["label"] for m in item["mods"]], ["화염 저항 +40% (룬)", "총 원소 저항 +30%"])
        self.assertEqual(item["selected"], [])
        q = json.loads(trade.query(item, [0, 1], "kakao"))["query"]
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "rune.stat_3372524247", "value": {"min": 32}},
            {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 24}}])

    def test_percent_bounds_on_advanced_rolls_require_matching_units(self):
        item = items.parse(RING + "화염 저항 +40% (＋35％ ～ ＋45％)\n냉기 저항 -10% (-15%~-5%)")
        self.assertEqual([m["roll"] for m in item["mods"]], [40, 30])
        self.assertEqual(item["selected"], [0])
        q = json.loads(trade.query(item, [0, 1], "global"))["query"]
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "explicit.stat_3372524247", "value": {"min": 32}},
            {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 24}}])
        for line in ("화염 저항 +40% (35%-45)", "화염 저항 +40% (35-45%)",
                     "화염 저항 +40% (35%-45% 추가)", "힘 +40 (35%-45%)"):
            self.assertEqual(items.parse(RING + line)["mods"], [], line)

    def test_unrecognized_tag_cannot_supply_part_of_stat_id(self):
        item = items.parse(RING + "저항 +30% (explicit 화염)\n최대치 +100 (explicit 생명력)")
        self.assertEqual(item["mods"], [])

    def test_crafted_stats_are_optional_and_count_once_per_key(self):
        item = items.parse(RING + """화염 저항 +20%
화염 저항 +8% (제작된)
화염 저항 +8% (crafted)
냉기 저항 +9% (제작된)
번개 저항 +10% (제작된)
모든 원소 저항 +5% (제작된)
힘 +3 (제작된)
지능 +4 (제작된)
민첩 +5 (제작된)
모든 능력치 +6 (제작된)""")
        self.assertEqual(item["selected"], [0])
        self.assertEqual([m["roll"] for m in item["mods"]], [20, 8, 9, 10, 3, 4, 5, 6, 47, 30])
        self.assertTrue(all(m["id"].startswith("crafted.") for m in item["mods"][1:8]))
        self.assertEqual(item["mods"][1]["label"], "화염 저항 +8% (제작된)")
        for market in ("global", "kakao"):
            q = json.loads(trade.query(item, [1], market))["query"]
            self.assertEqual(q["stats"][0]["filters"], [{"id": "explicit.stat_3372524247", "value": {"min": 6}}])

    def test_literal_numbers_signs_and_percent_range(self):
        item = items.parse(RING + """주문의 투사체 연쇄 +2회
최근 4초 이내 플레이어의 명중으로 제거된 타락한 피 10당 1초마다 생명력 25 재생
생명력 최대치의 3%-7%와 동일한 물리 가시 피해 획득
최대 화염 주입 -1
기본 에너지 보호막 재충전 지연 -2초""")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [
            ("explicit.stat_1517628125", 2),
            ("explicit.stat_453218056", 25),
            ("explicit.stat_2163764037", 5),
            ("explicit.stat_4231559485", 2)])

    def test_literal_minus_keeps_the_label_and_queries_the_reduction(self):
        item = items.parse(RING + "기본 에너지 보호막 재충전 지연 −0.5초\n벙커 파괴자 시전 시 소환수 부활 타이머 -5초")
        self.assertIn("-0.5초", item["mods"][0]["label"])
        for market in ("global", "kakao"):
            q = json.loads(trade.query(item, item["selected"], market))["query"]
            self.assertEqual(q["stats"][0]["filters"], [
                {"id": "explicit.stat_4231559485", "value": {"min": 0.4}},
                {"id": "explicit.stat_153446468", "value": {"min": 4}}])
        for sign in ("+", "", "+-", "--"):
            self.assertEqual(items.parse(RING + f"기본 에너지 보호막 재충전 지연 {sign}0.5초")["mods"], [])
