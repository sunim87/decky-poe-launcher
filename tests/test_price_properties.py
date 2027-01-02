import json
import unittest

from price_check import items, trade


BOW = "아이템 종류: 활\n아이템 희귀도: 희귀\n바람의 눈\n조잡한 활\n--------\n"


class PropertyTests(unittest.TestCase):
    def test_inconsistent_combined_damage_cannot_supply_total_dps(self):
        for split in ("화염 피해: 40-60", "냉기 피해: 1-?\n번개 피해: 1-9",
                      "Fire Damage: 10-20\nCold Damage: 20-40"):
            item = items.parse(BOW + "물리 피해: 5-15\n원소 피해: 10-20\n초당 공격 횟수: 2\n" + split)
            with self.subTest(split=split):
                self.assertEqual([m["id"] for m in item["mods"]],["equipment.pdps","equipment.aps"])

    def test_item_level_cap_is_optional_and_can_be_raised_to_actual_level(self):
        item = items.parse("아이템 종류: 반지\n희귀\n시험\n황금 반지\n--------\n아이템 레벨: 86")
        self.assertEqual(item["mods"], [dict(id="type.ilvl", label="아이템 레벨 86", roll=86, minimum=82)])
        self.assertEqual(item["selected"], [])
        for market in ("kakao", "global"):
            for selected, minimums, expected in (([], None, None), ([0], None, {"min": 82}),
                                                  ([0], [86], {"min": 86}), ([0], [78], {"min": 78})):
                filters = json.loads(trade.query(item, selected, market, minimums))["query"]["filters"]
                self.assertEqual(filters["type_filters"]["filters"].get("ilvl"), expected)

    def test_item_level_caps_use_exact_class_and_keep_lower_levels(self):
        for group, base, cap in (
            ("마법봉", "매서운 마법봉", 80), ("Wands", "매서운 마법봉", 80),
            ("지팡이", "잿빛 지팡이", 80), ("Staves", "잿빛 지팡이", 80),
            ("육척봉", "비호 육척봉", 82), ("Quarterstaves", "비호 육척봉", 82),
            ("장화", "지지자 레깅스", 82), ("타지", "금빛 타지", 82), ("Foci", "사슴 뿔 집중구", 82),
            ("쇠뇌", "합금 석궁", 82), ("화살통", "뭉툭한 화살통", 82), ("셉터", "시간 셉터", 82),
        ):
            header = "Item Class" if group.isascii() else "아이템 클래스"
            for actual in (cap - 1, cap, 85):
                with self.subTest(group=group, actual=actual):
                    item = items.parse(f"{header}： {group}\n일반\n{base}\n--------\nItem Level: {actual}")
                    self.assertEqual((item["mods"][0]["roll"], item["mods"][0]["minimum"]), (actual, min(actual, cap)))
        magic = items.parse("아이템 분류: 활\n마법\n민첩한 조잡한 활\n--------\n아이템 레벨: 86")
        self.assertEqual(magic["mods"][0]["minimum"], 82)

    def test_no_item_level_cap_for_unknown_classes_uniques_or_listing_details(self):
        for header in ("아이템 종류: 반지\n고유\n벤토의 도박\n황금 반지", "일반\n황금 반지",
                       "아이템 종류: 주얼\n일반\n에메랄드", "아이템 종류: 기타 지팡이\n일반\n잿빛 지팡이"):
            item = items.parse(header + "\n--------\n아이템 레벨: 86")
            self.assertEqual(item["mods"][0]["minimum"], 86)
        self.assertEqual(trade._details({"ilvl": 86}, {})["type.ilvl"], "아이템 레벨 86")

    def test_special_states_are_exact_lines_not_names_notes_or_flavour(self):
        for flags in ("복제됨\n축성됨","복제된\n축성된","Mirrored\nSanctified"):
            bow=items.parse(BOW+flags)
            self.assertTrue(bow["mirrored"] and bow["sanctified"])
        ring=items.parse("희귀\n복제됨\n황금 반지\n--------\n축성된 예시\n메모: 예시\n축성됨")
        self.assertNotIn("mirrored",ring)
        self.assertNotIn("sanctified",ring)

    def test_english_damage_ranges_in_displayed_values(self):
        text = "Physical Damage: 10 to 20\nElemental Damage: 5 to 15, 2 to 4\nAttacks per Second: 1.50"
        self.assertEqual([m["roll"] for m in items.parse(BOW + text)["mods"]], [42,22.5,19.5,1.5])

    def test_linked_property_names_match_plain_clipboard_and_listing(self):
        bow = items.parse(BOW + "[Physical|물리] 피해: 10-20\n초당 공격 횟수: 1.20\n[Life|생명력] 최대치 +30")
        self.assertEqual([m["roll"] for m in bow["mods"]], [30, 18, 18, 1.2])
        gem = items.parse("젬\n가스 화살\n--------\n[Quality|퀄리티]: +20%\n레벨: 17")
        self.assertEqual(gem["quality"], 20)

    def test_equipment_quality_is_an_optional_minimum_without_changing_gems(self):
        for line in ("퀄리티: +20% (증강)", "Quality: +20%", "퀄리티：20%", "퀄리티：＋20％"):
            item = items.parse(BOW + line)
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"], [dict(id="type.quality", label="퀄리티 20%", roll=20, minimum=16)])
            for market in ("kakao", "global"):
                initial = json.loads(trade.query(item, [], market))["query"]
                self.assertNotIn("quality", initial["filters"]["type_filters"]["filters"])
                custom = json.loads(trade.query(item, [0], market, [19]))["query"]
                self.assertEqual(custom["filters"]["type_filters"]["filters"]["quality"], {"min": 19})
        for line in ("퀄리티: +0%", "퀄리티: 150%", "Quality: 15.5%", "퀄리티: 20% 증가", "퀄리티: 12%\n퀄리티: 8%"):
            self.assertEqual(items.parse(BOW + line)["mods"], [])
        gem = items.parse("젬\n가스 화살\n--------\n퀄리티: +20%")
        self.assertEqual(gem["mods"], [])
        self.assertEqual(gem["quality"], 20)

    def test_sceptre_spirit_compares_displayed_total_only_when_enabled(self):
        sceptre = "희귀\n테스트\n성소 셉터\n--------\n"
        for text in ("정신력: 120 (증강)", "정신력：＋120", "Spirit: 120 (augmented)"):
            item = items.parse(sceptre + text + "\n정신력 +20 (제작된)")
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"][-1],
                             dict(id="equipment.spirit", label="정신력 120", minimum=96, roll=120))
            for market in ("kakao", "global"):
                original = json.loads(trade.query(item, [], market))["query"]["filters"]
                self.assertNotIn("equipment_filters", original)
                q = json.loads(trade.query(item, [len(item["mods"]) - 1], market))["query"]
                self.assertEqual(q["filters"]["equipment_filters"]["filters"], {"spirit": {"min": 96}})
                self.assertEqual(q["stats"][0]["filters"], [])
        for line in ("정신력: -10", "정신력: 20%", "정신력: 120\nSpirit: 100", "정신력 점유: 30"):
            self.assertEqual(items.parse(sceptre + line)["mods"], [])
        self.assertEqual(items.parse("젬\n가스 화살\n--------\n정신력: 30")["mods"], [])

    def test_runic_ward_is_distinct_from_percent_increase_and_energy_shield(self):
        boots = "희귀\n테스트\n룬벼림 가죽판금 장화\n--------\n"
        for line in ("룬 수호: 1,250 (증강)", "Runic Ward: 1 250", "룬 수호：1250"):
            item = items.parse(boots + line + "\n에너지 보호막: 100\n룬 수호 15% 증가")
            self.assertEqual(item["selected"], [0])
            self.assertEqual([m["label"] for m in item["mods"]], ["룬 수호 15% 증가", "에너지 보호막 100", "룬 수호 1,250"])
            for market in ("kakao", "global"):
                q = json.loads(trade.query(item, [2], market))["query"]
                self.assertEqual(q["filters"]["equipment_filters"]["filters"], {"ward": {"min": 1000}})
                self.assertEqual(q["stats"][0]["filters"], [])
        for line in ("룬 수호: 20% 증가", "룬 수호: 0", "룬 수호: 123\nRunic Ward: 234", "최대 룬 수호: 30"):
            self.assertEqual(items.parse(boots + line)["mods"], [])

    def test_displayed_defences_are_optional_equipment_filters(self):
        for details in ("방어도: 1,234 (증강)\n회피: 1\u202f010\n에너지 보호막：125",
                        "Armour: 1234\nEvasion Rating: 1 010 (augmented)\nEnergy Shield: 125"):
            item = items.parse("희귀\n시험\n강철 판금 갑옷\n--------\n" + details + "\n--------\n생명력 최대치 +80")
            self.assertEqual(item["selected"], [0])
            self.assertEqual([m["label"] for m in item["mods"][1:]],
                             ["방어도 1,234", "회피 1,010", "에너지 보호막 125"])
            for market in ("kakao", "global"):
                initial = json.loads(trade.query(item, item["selected"], market))["query"]["filters"]
                self.assertNotIn("equipment_filters", initial)
                q = json.loads(trade.query(item, [1, 2, 3], market))["query"]
                self.assertEqual(q["filters"]["equipment_filters"]["filters"],
                                 {"ar": {"min": 987}, "ev": {"min": 808}, "es": {"min": 100}})

    def test_ignore_ambiguous_defences_and_non_equipment(self):
        header = "일반\n강철 판금 갑옷\n--------\n"
        for bad in ("방어도: 1,23", "회피: 100%", "에너지 보호막: -10", "방어도: 0", "Armour: 100 (unknown)",
                    "회피: 100\nEvasion Rating: 200", "방어도: 200\n방어도: 300", "메모: x\n회피: 500"):
            with self.subTest(bad=bad):
                self.assertEqual(items.parse(header + bad)["mods"], [])
        self.assertEqual(items.parse("젬\n가스 화살\n--------\n레벨: 15\n방어도: 10")["mods"], [])

    def test_uncut_gem_uses_one_consistent_price_level(self):
        for label, detail in (("미가공 스킬 젬", "젬 레벨: 20"), ("미가공 스킬 젬 (20레벨)", "요구 사항: 레벨 80")):
            gem = items.parse(f"젬\n{label}\n--------\n{detail}")
            self.assertEqual((gem["level"], gem["base"]), (20, "Uncut Skill Gem (Level 20)"))
        for label, detail in (("미가공 스킬 젬", "젬 레벨: 1,5"), ("미가공 스킬 젬 (20레벨)", "레벨: 12"),
                              ("가스 화살", "레벨: 15\n레벨: 16")):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, "레벨|수치"):
                items.parse(f"젬\n{label}\n--------\n{detail}")

    def test_conflicting_equipment_aliases_never_choose_by_language(self):
        for pair in ("아이템 레벨: 50\nItem Level: 60", "퀄리티: 20%\nQuality: 10%", "홈: S S\nSockets: S S S",
                     "치명타 확률: 7%\nCritical Hit Chance: 13%", "막기 확률: 20%\nChance to Block: 25%",
                     "초당 공격 횟수: 1.2\nAttacks per Second: 2.4\n물리 피해: 50-100"):
            for text in (pair, "\n".join(reversed(pair.splitlines()))):
                with self.subTest(text=text):
                    self.assertEqual(items.parse(BOW + text)["mods"], [])
        same = items.parse(BOW + "아이템 레벨: 50\nItem Level: 50")
        self.assertEqual([m["roll"] for m in same["mods"]], [50])
        mixed = items.parse(BOW + "물리 피해: 50-100\nPhysical Damage: 5-10\n초당 공격 횟수: 2\n화염 피해: 5-10")
        self.assertEqual([(m["id"], m["roll"]) for m in mixed["mods"]],
                         [("equipment.edps", 15), ("equipment.aps", 2)])

    def test_ambiguous_support_sockets_do_not_fall_back_to_other_sockets(self):
        for details in ("보조 홈: 3\n보조 홈: 4", "보조 홈: 3\nSupport Sockets: 4", "보조 홈:"):
            gem = items.parse("젬\n가스 화살\n--------\n홈: S S\n" + details)
            self.assertEqual(gem["mods"], [])

    def test_large_dps_shows_the_same_value_as_full_strength_search(self):
        obj = items.parse(BOW + "물리 피해: 12345-15290\n초당 공격 횟수: 8.82")
        self.assertEqual(obj["mods"][0]["label"], "총 DPS 121870.4")
        self.assertEqual(obj["mods"][0]["roll"], 121870.4)

    def test_weapon_aps_is_a_separate_optional_minimum(self):
        for line, speed, minimum in (("초당 공격 횟수: 1.54 (증강)", 1.54, 1.23),
                                     ("Attacks per Second: 0.85 (augmented)", .85, .68),
                                     ("초당 공격 횟수: 2", 2, 1.6)):
            item = items.parse(BOW + line)
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"][0]["id"], "equipment.aps")
            self.assertEqual(item["mods"][0]["step"], .01)
            self.assertEqual(item["mods"][0]["roll"], speed)
            for market in ("global", "kakao"):
                initial = json.loads(trade.query(item, [], market))["query"]["filters"]
                self.assertNotIn("equipment_filters", initial)
                filters = json.loads(trade.query(item, [0], market))["query"]["filters"]
                self.assertEqual(filters["equipment_filters"]["filters"], {"aps": {"min": minimum}})
        for value in ("0", "-2", "1.50%", "1.55 (unknown)", "1.2.3"):
            self.assertEqual(items.parse(BOW + "물리 피해: 10-20\n초당 공격 횟수: " + value)["mods"], [])

    def test_mixed_gem_or_currency_headers_cannot_query_another_item(self):
        for header in ("젬\n미가공 스킬 젬 (15레벨)\n황금 반지", "젬\n가스 화살\n치명타 시 시전",
                       "화폐\n신성한 오브\n황금 반지", "화폐\n미가공 스킬 젬\n황금 반지"):
            with self.subTest(header=header), self.assertRaises(ValueError):
                items.parse(header + "\n--------\n레벨: 15")

    def test_equipment_title_does_not_override_base_with_uncut_gem(self):
        for title in ("미가공 스킬 젬", "미가공 스킬 젬 (15레벨)"):
            ring = items.parse(f"희귀\n{title}\n황금 반지\n--------\n레벨: 15\n아이템 레벨: 80")
            self.assertEqual((ring["rarity"], ring["base"]), ("Rare", "Gold Ring"))
            self.assertEqual(ring["mods"][0]["id"], "type.ilvl")
            for market, expected in (("kakao", "황금 반지"), ("global", "Gold Ring")):
                q = json.loads(trade.query(ring, [], market))["query"]
                self.assertEqual(q["type"], expected)
                self.assertNotIn("name", q)

    def test_uncut_name_does_not_mask_an_invalid_level_field(self):
        gem = "젬\n미가공 스킬 젬 (20레벨)\n--------\n"
        for detail in ("레벨: ?", "레벨: 19\n레벨: ?", "레벨: 20\nGem Level: 0", "젬 레벨: 20/??"):
            with self.subTest(detail=detail), self.assertRaisesRegex(ValueError, "레벨"):
                items.parse(gem + detail)
        self.assertEqual(items.parse(gem + "요구 사항:\n레벨: 70")["level"], 20)
        self.assertEqual(items.parse(gem + "레벨：＋20")["level"], 20)

    def test_full_width_quality_and_level_are_exact_gem_filters(self):
        item = items.parse("젬\n가스 화살\n--------\n레벨：＋15\n퀄리티：＋20％ (증강)")
        for market in ("global", "kakao"):
            filters = json.loads(trade.query(item, [], market))["query"]["filters"]
            self.assertEqual(filters["type_filters"]["filters"]["quality"], {"min": 20, "max": 20})
            self.assertEqual(filters["misc_filters"]["filters"]["gem_level"], {"min": 15, "max": 15})

    def test_korean_weapon_uses_displayed_damage_and_all_sockets(self):
        item = items.parse(BOW + """퀄리티: +20% (증강)
물리 피해: 100-200 (증강)
화염 피해: 10~20 (화염)
냉기 피해: 20-30 (냉기)
번개 피해: 2-12 (번개)
카오스 피해: 2-4
초당 공격 횟수: 1.50 (증강)
--------
요구 사항: 레벨 70, 민첩 100
--------
홈: S S
--------
아이템 레벨: 82
--------
물리 피해 40% 증가 (룬)
화염 피해 10~20 추가
공격 속도 25% 증가""")
        mods = {m["id"]: (m["roll"], m["minimum"]) for m in item["mods"] if ".stat_" not in m["id"]}
        self.assertEqual(mods, {"type.quality": (20, 16), "equipment.dps": (300, 240),
                                "equipment.pdps": (225, 180), "equipment.edps": (70.5, 56.4), "equipment.aps": (1.5, 1.2),
                                "type.ilvl": (82, 82), "equipment.total_augment_sockets": (2, 2)})
        self.assertTrue(all(item["mods"][i]["id"].startswith("explicit.") for i in item["selected"]))

    def test_alternate_separators_in_displayed_damage_match_added_damage(self):
        item = items.parse(BOW + "원소 피해: 10～20, 10－20\n초당 공격 횟수: 2\n화염 피해 10～20 추가")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"] if m["id"].startswith("equipment.")],
                         [("equipment.dps", 60), ("equipment.edps", 60), ("equipment.aps", 2)])
        self.assertEqual(item["mods"][0]["roll"], 15)

    def test_grouped_damage_and_multiple_elemental_ranges(self):
        item = items.parse(BOW + """Physical Damage: 838-1\u00a0270 (augmented)
Elemental Damage: 10-20 (fire), 2-8 (cold)
Attacks per Second: 1.90 (augmented)
Sockets: S S S
Item Level: 81""")
        mods = {m["id"]: m for m in item["mods"]}
        self.assertEqual(mods["equipment.dps"]["roll"], 2040.6)
        self.assertEqual(mods["equipment.pdps"]["label"], "물리 DPS 2002.6")
        self.assertEqual(mods["equipment.total_augment_sockets"]["minimum"], 3)
        self.assertEqual(mods["type.ilvl"]["minimum"], 81)

    def test_thousands_separator_is_distinct_from_range_separator(self):
        item = items.parse(BOW + "물리 피해: 1,000-1,200 (증강)\n원소 피해: 10-20,300-1,100\n초당 공격 횟수: 1.5")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]],
                         [("equipment.dps", 2722.5), ("equipment.pdps", 1650), ("equipment.edps", 1072.5),
                          ("equipment.aps", 1.5)])

    def test_elemental_only_does_not_count_damage_twice(self):
        item = items.parse(BOW + "원소 피해: 10-20, 20-30\n화염 피해: 10-20\n초당 공격 횟수: 1.5")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.dps", 60), ("equipment.edps", 60), ("equipment.aps", 1.5)])

    def test_critical_chance_and_block_use_displayed_percentages(self):
        shield = "일반\n귀족 거대 방패\n--------\n"
        for header, line, key, minimum in (
            (BOW, "치명타 확률: 6.50% (증강)", "crit", 5.2),
            (BOW, "Critical Hit Chance: 7.25%", "crit", 5.8),
            (shield, "막기 확률: 35% (증강)", "block", 28),
            (shield, "Chance to Block: 30%", "block", 24),
        ):
            item = items.parse(header + line)
            self.assertEqual(item["selected"], [])
            if key == "crit":
                self.assertEqual(item["mods"][0]["step"], .01)
            q = json.loads(trade.query(item, [0], "kakao"))["query"]
            self.assertEqual(q["filters"]["equipment_filters"]["filters"], {key: {"min": minimum}})
        for line in ("치명타 확률: 9", "막기 확률: 101%", "막기 확률: 20% 증가", "Critical Hit Chance: 0%"):
            self.assertEqual(items.parse(shield + line)["mods"], [])

    def test_elemental_search_excludes_chaos_and_physical(self):
        item = items.parse(BOW + "물리 피해: 10-20\n카오스 피해: 20-30\n화염 피해: 10-20\n초당 공격 횟수: 2")
        self.assertEqual(item["selected"], [])
        for market in ("kakao", "global"):
            q = json.loads(trade.query(item, [2], market))["query"]
            self.assertEqual(q["filters"]["equipment_filters"]["filters"], {"edps": {"min": 24}})

    def test_invalid_elemental_range_preserves_physical_dps(self):
        for damage in ("원소 피해: 10-20, ?", "원소 피해:", "화염 피해: ", "냉기 피해: " + "9" * 150,
                       "번개 피해: 1-10\n번개 피해: 2-20"):
            with self.subTest(damage=damage):
                item = items.parse(BOW + f"물리 피해: 10-20\n{damage}\n초당 공격 횟수: 1.5")
                self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.pdps", 22.5), ("equipment.aps", 1.5)])

    def test_invalid_damage_range_cannot_supply_dps_but_speed_is_independent(self):
        item = items.parse(BOW + "물리 피해: 15-10\n초당 공격 횟수: 1.4\n아이템 레벨: 80x")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.aps", 1.4)])

    def test_missing_or_invalid_properties_and_notes_are_ignored(self):
        for body in ("물리 피해: 10-20\n아이템 레벨: 0\n홈: S ?",
                     "홈: S---S\n아이템 레벨: 80\n아이템 레벨: 81",
                     "물리 피해: 15-10\n초당 공격 횟수: ?\n아이템 레벨: 80x",
                     "메모: 복사된 텍스트\n홈: S S\n아이템 레벨: 82\n물리 피해: 5-8\n초당 공격 횟수: 1"):
            self.assertEqual(items.parse(BOW + body)["mods"], [])

    def test_only_cut_gems_with_explicit_sockets_have_a_socket_filter(self):
        gem = "아이템 희귀도: 젬\n가스 화살\n--------\n레벨: 15\n"
        for text in ("보조 홈: 3", "홈: S S S", "Support Sockets: 3", "Sockets: G-R-B"):
            item = items.parse(gem + text)
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"], [dict(id="misc.gem_sockets", label="젬 소켓 3개", roll=3, minimum=3)])
        self.assertEqual(items.parse(gem)["mods"], [])
        self.assertEqual(items.parse(gem.replace("가스 화살", "미가공 스킬 젬") + "홈: 2")["mods"], [])

    def test_gem_level_quality_and_sockets_are_independent_of_requirements(self):
        gem = "아이템 희귀도: 젬\n치명타 시 시전\n--------\n"
        item = items.parse(gem + "레벨: 19 (최대)\n퀄리티: +20% (증강)\n--------\n요구 사항: 레벨 84\n--------\n홈: G G G G G ")
        self.assertEqual((item["level"], item["quality"], item["mods"][0]["roll"]), (19, 20, 5))
        for values in ("레벨: 16x", "젬 레벨: ,", "퀄리티: +15.7%", "퀄리티: 1,5%"):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError,"수치"):
                items.parse(gem + values)
        for values in ("Requires:\nLevel: 84", " 요구 사항:\n 레벨: 84"):
            with self.subTest(values=values):
                item = items.parse(gem + values)
                self.assertEqual((item["level"], item["quality"]), (None, None))

    def test_gem_filters_reject_partial_numbers_and_preserve_zero_quality(self):
        gem = "젬\n가스 화살\n--------\n"
        for line in ("레벨: 0", "레벨: 15/??", "레벨: 15%", "레벨: 15\n레벨: ?", "퀄리티: +12%abc"):
            with self.subTest(line=line), self.assertRaisesRegex(ValueError,"수치"):
                items.parse(gem + line)
        item = items.parse(gem + "Level: 15/20 (augmented)\nQuality: +0%")
        self.assertEqual((item["level"], item["quality"]), (15, 0))

    def test_compact_stack_label_and_full_width_numbers_do_not_fall_back_to_one(self):
        orb = "화폐\n신성한 오브\n--------\n"
        for line in ("중첩개수: 7/10", "중첩 개수：＋７／１０", "Stack Size: ７/１０"):
            with self.subTest(line=line):
                self.assertEqual(items.parse(orb + line)["stack"], 7)
        stash = items.parse(orb + "중첩 개수: １１／１０")
        self.assertEqual((stash["stack"], stash["maxStack"]), (11, 10))
        for line in ("중첩개수: ?", "중첩 개수 7/10", "중첩 개수: 3/10\n중첩개수: 7/10"):
            with self.subTest(line=line), self.assertRaisesRegex(ValueError, "중첩 개수"):
                items.parse(orb + line)

    def test_full_width_gem_numbers_use_catalog_names_and_consistent_levels(self):
        gem = items.parse("젬\n가스 화살\n--------\n젬레벨：１５／２０\n퀄리티：＋２０％")
        self.assertEqual((gem["level"], gem["quality"]), (15, 20))
        for name in ("미가공 스킬 젬（１５레벨）", "미가공 스킬 젬 （15 레벨）"):
            with self.subTest(name=name):
                item = items.parse(f"젬\n{name}\n--------\n요구 사항:\n레벨: 75")
                self.assertEqual((item["level"], item["baseLabel"]), (15, "미가공 스킬 젬 (15레벨)"))
                self.assertEqual(item["base"], "Uncut Skill Gem (Level 15)")
        with self.assertRaisesRegex(ValueError, "레벨"):
            items.parse("젬\n미가공 스킬 젬 (15레벨)\n--------\n젬레벨: 10")

    def test_full_width_weapon_rolls_and_defences(self):
        item = items.parse(BOW + "물리 피해：１０－２０\n초당 공격 횟수：１．５０\n치명타 확률：７．２５％")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]],
                         [("equipment.crit", 7.25), ("equipment.dps", 22.5),
                          ("equipment.pdps", 22.5), ("equipment.aps", 1.5)])
        item = items.parse("일반\n강철 판금 갑옷\n--------\n방어도：１，２５０")
        self.assertEqual(item["mods"][0]["roll"], 1250)

    def test_grouped_stack_size_still_uses_current_count(self):
        for count in ("1,234", "1\u00a0234"):
            item = items.parse(f"화폐\n신성한 오브\n--------\n중첩 개수: {count}/5,000")
            self.assertEqual(item["stack"], 1234)
            self.assertEqual(item["maxStack"], 5000)
        self.assertNotIn("maxStack", items.parse("화폐\n신성한 오브\n--------\n중첩 개수: 3"))
        with self.assertRaisesRegex(ValueError, "중첩 개수"):
            items.parse("화폐\n신성한 오브\n--------\n중첩 개수: 3/1,000,001")

    def test_unreadable_stack_is_not_quoted_as_one(self):
        orb = "화폐\n신성한 오브\n--------\n"
        self.assertEqual(items.parse(orb)["stack"], 1)
        for count in ("0/10", "1,23/10", "4.5/10", "?/10", "2%", "2/0", "2/3x", "11/0", "3/10\n중첩 개수: ?", "3/10\nStack Size: 3/20", "1,000,001"):
            with self.subTest(count=count), self.assertRaisesRegex(ValueError, "중첩 개수"):
                items.parse(orb + f"중첩 개수: {count}")

    def test_gem_rarity_takes_priority_over_rune_suffix(self):
        for name in ("뇌진탕 룬", "전도성 룬", "치유 룬"):
            gem = items.parse(f"아이템 희귀도: 젬\n{name}\n--------\n레벨: 14\n홈: S S")
            self.assertEqual((gem["rarity"], gem["baseLabel"], gem["level"]), ("Gem", name, 14))
            self.assertEqual(gem["mods"][0]["id"], "misc.gem_sockets")
        self.assertEqual(items.parse("일반\n돌 룬\n--------\n중첩 개수: 3/10")["stack"], 3)

    def test_runes_without_a_rune_suffix_use_class_or_stack(self):
        for name in ("조각된 교활함", "조각된 위엄", "조각된 장난기", "조각된 참을성", "큰까마귀의 손길에 닿은 파편"):
            for header, detail, count in (("아이템 종류: 룬\n", "", 1), ("Item Class: Runes\n", "", 1),
                                          ("", "중첩 개수: 3/10", 3)):
                with self.subTest(name=name, header=header):
                    rune = items.parse(f"{header}아이템 희귀도: 일반\n{name}\n--------\n{detail}")
                    self.assertEqual((rune["rarity"], rune["stack"]), ("Currency", count))

    def test_trade_only_stackables_work_without_stack_size_and_do_not_override_gear(self):
        for name in ("가속의 에센스","갑각 기폭제","균열 파편","혈귀의 정수","원기 회복의 징조",
                     "고대 농축된 액체 두려움","액체 집착"):
            item=items.parse(f"일반\n{name}\n--------\n")
            self.assertEqual((item["rarity"],item["stack"],item["officialOnly"]),("Currency",1,True))
            self.assertNotIn("officialOnly",items.parse(f"희귀\n{name}\n황금 반지\n--------\n"))
        self.assertNotIn("officialOnly",items.parse("화폐\n기회의 파편\n--------\n"))

    def test_equipment_named_after_a_rune_is_not_currency(self):
        item = items.parse("아이템 종류: 반지\n아이템 희귀도: 희귀\n상위 철 룬\n황금 반지\n--------\n아이템 레벨: 77")
        self.assertEqual((item["rarity"], item["base"]), ("Rare", "Gold Ring"))
        self.assertEqual(item["mods"][0]["roll"], 77)
        magic = items.parse("마법\n루비 반지 철 룬\n--------\n아이템 레벨: 51")
        self.assertEqual((magic["rarity"], magic["base"]), ("Magic", "Ruby Ring"))
        with self.assertRaises(ValueError):
            items.parse("고유\n상위 철 룬\n황금 반지\n--------\n아이템 레벨: 77")

    def test_second_item_header_cannot_mix_modifiers_corruption_or_stack_counts(self):
        first = BOW + "생명력 최대치 +30\n"
        for header in ("아이템 종류: 반지\n아이템 희귀도: 희귀", "아이템 등급：희귀", "Rarity: Rare", "희귀"):
            second = header + "\n다른 반지\n루비 반지\n--------\n모든 원소 저항 +20%\n타락"
            with self.subTest(header=header), self.assertRaisesRegex(ValueError, "여러 아이템"):
                items.parse(first + second)
            # Notes are outside the game-provided item data.
            self.assertFalse(items.parse(first + "메모: 예시\n" + second)["corrupted"])
        with self.assertRaisesRegex(ValueError, "여러 아이템"):
            items.parse("화폐\n신성한 오브\n--------\n희귀도: 화폐\n카오스 오브\n--------\n중첩 개수: 9/10")

    def test_second_item_without_separators_is_refused(self):
        first = BOW + "생명력 최대치 +30\n"
        for second in ("희귀\n다른 이름\n황금 반지\n냉기 저항 +20%", "화폐\n신성한 오브", "젬\n가스 화살\n레벨: 3",
                       "마법\n민첩한 황금 반지\n힘 +5", "아이템 희귀도: 고유\n이름", "Rare\nName\nGold Ring"):
            with self.subTest(second=second), self.assertRaisesRegex(ValueError, "여러 아이템"):
                items.parse(first + second)
        # One word of a description is not a header, and neither is a property.
        for text in ("희귀\n오래된 전설이 깃든 활", "화폐", "아이템 희귀도: +30%"):
            self.assertEqual(items.parse(first + text)["mods"][0]["label"], "생명력 최대치 +30")

    def test_properties_come_only_from_their_own_section(self):
        gloves = "아이템 종류: 장갑\n희귀\n시험\n찢긴 장갑\n--------\n"
        for required in ("요구사항:\n방어도: 9999", "요구 사항: 레벨 65\n방어도: 9999", "Requirements:\nArmour: 9999"):
            item = items.parse(gloves + "방어도: 120\n--------\n" + required
                               + "\n--------\n홈: S\n--------\n아이템 레벨: 80\n--------\n생명력 최대치 +30\n--------\n회피: 7777")
            self.assertEqual([m["label"] for m in item["mods"]], ["생명력 최대치 +30", "소켓 1개", "방어도 120", "아이템 레벨 80"])
        self.assertEqual(items.parse(gloves + "요구사항:\n방어도: 9999")["mods"], [])

    def test_gem_numbers_outside_the_supported_range_are_refused(self):
        gem = "젬\n가스 화살\n--------\n"
        for line in ("레벨: 999", "레벨: 101", "레벨: 20/999", "퀄리티: +999%", "퀄리티: +101%"):
            with self.subTest(line=line), self.assertRaisesRegex(ValueError, "수치"):
                items.parse(gem + line)
        item = items.parse(gem + "레벨: 21/20\n퀄리티: +23%")
        self.assertEqual((item["level"], item["quality"]), (21, 23))

    def test_magic_bases_use_complete_words_without_catalog_order_ties(self):
        for name in ("민첩한 황금  반지", "민첩한 황금\u202f반지", "민첩한 황금\t반지"):
            item = items.parse(f"마법\n{name}\n--------\n아이템 레벨: 30")
            self.assertEqual((item["baseLabel"], item["base"]), ("황금 반지", "Gold Ring"))
            for market, expected in (("kakao", "황금 반지"), ("global", "Gold Ring")):
                q = json.loads(trade.query(item, [], market))["query"]
                self.assertEqual(q["type"], expected)
        for name in ("루비 반지 황금 반지", "황금 반지 루비 반지"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                items.parse(f"마법\n{name}\n--------\n아이템 레벨: 30")
        nested = items.parse("마법\n민첩한 제련된 균열 반지\n--------\n아이템 레벨: 30")
        self.assertEqual(nested["base"], "Refined Breach Ring")

    def test_quality_prefixes_keep_the_catalog_name(self):
        for text, base in (("젬\n상급 가스 화살", "가스 화살"), ("일반\n특출난 황금 반지", "황금 반지"),
                           ("희귀\n활의 불꽃\n상급 조잡한 활", "조잡한 활"), ("고유\n헤드헌터\n상급 무거운 허리띠", "무거운 허리띠"),
                           ("일반\n특출난 베리시움", "특출난 베리시움")):
            item = items.parse(text + "\n--------\n퀄리티: +20%")
            self.assertEqual(item["baseLabel"], base)

    def test_nonbreaking_space_does_not_hide_stack_or_gem_requirement_headers(self):
        for space in ("\u00a0", "\u202f", "\u3000", "  ", "\t"):
            with self.subTest(space=space):
                orb = items.parse(f"화폐\n신성한 오브\n--------\n중첩{space}개수: 7/10")
                self.assertEqual(orb["stack"], 7)
                text = f"젬\n가스 화살\n--------\n요구{space}사항:\n레벨: 84"
                gem = items.parse(text)
                self.assertIsNone(gem["level"])
                q = json.loads(trade.query(gem, [], "global"))["query"]
                self.assertNotIn("gem_level", q["filters"]["misc_filters"]["filters"])
                leveled = items.parse(text.replace("--------", "--------\n젬 레벨: 15"))
                self.assertEqual(leveled["level"], 15)

    def test_normalized_markers_and_notes_are_scoped_to_item_details(self):
        for marker in ("미확인（등급 2）", "미식별", "미감정 (등급 1)", "Unidentified（Tier 2）"):
            with self.subTest(marker=marker), self.assertRaisesRegex(ValueError, "미확인 아이템"):
                items.parse(BOW + marker)
            for prefix in ("메모: 가격", "Note: test", "[Note|메모]: 가격"):
                self.assertEqual(items.parse(BOW + prefix + "\n" + marker), items.parse(BOW))
        item = items.parse(BOW + "두\u00a0번 타락")
        self.assertTrue(item["corrupted"])
        note = items.parse(BOW + "아이템 레벨: 82\n\u00a0메모: 가격\n힘 +90\n타락")
        self.assertEqual([m["id"] for m in note["mods"]], ["type.ilvl"])
        self.assertFalse(note["corrupted"])
        rare = items.parse("희귀\n타락\n황금 반지\n--------\n아이템 레벨: 70")
        self.assertFalse(rare["corrupted"])

    def test_tier_and_space_padded_item_markers(self):
        for marker in ("미확인(등급 2)", " 미확인 (등급 2)", "Unidentified(Tier 2)"):
            with self.subTest(marker=marker), self.assertRaises(ValueError):
                items.parse(BOW + marker)
        for marker in ("타락 ", " 두 번 타락", "Corrupted "):
            self.assertTrue(items.parse(BOW + marker + "\n--------\n다른 설명")["corrupted"])

    def test_identification_uses_the_whole_visible_marker_not_a_description_prefix(self):
        unique = "고유\n벤토의 도박\n황금 반지\n--------\n화염 저항 +30%\n"
        for text in ("미확인 아이템을 감정할 수 있습니다.", "Unidentified items", "[Unidentified|미감정] 상태일 때"):
            with self.subTest(text=text):
                self.assertEqual(items.parse(unique + text), items.parse(unique))
                self.assertEqual(items.parse(BOW + text), items.parse(BOW))
        for marker in ("[Unidentified|미확인]（등급 2）", "[미식별]", "미감정 아이템"):
            with self.subTest(marker=marker), self.assertRaisesRegex(ValueError, "미확인 아이템"):
                items.parse(BOW + marker)
        unidentified = items.parse("고유\n황금 반지\n--------\n[Unidentified|미확인]\n[Corrupted|타락]")
        self.assertTrue(unidentified["corrupted"])
        self.assertGreater(len(unidentified["uniqueChoices"]), 1)
