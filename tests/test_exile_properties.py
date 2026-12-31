import unittest

from exiledeck import items


BOW = "아이템 종류: 활\n아이템 희귀도: 희귀\n바람의 눈\n조잡한 활\n--------\n"


class PropertyTests(unittest.TestCase):
    def test_uncut_gem_uses_one_consistent_price_level(self):
        for label, detail in (("미가공 스킬 젬", "젬 레벨: 20"), ("미가공 스킬 젬 (20레벨)", "요구 사항: 레벨 80")):
            gem = items.parse(f"젬\n{label}\n--------\n{detail}")
            self.assertEqual((gem["level"], gem["base"]), (20, "Uncut Skill Gem (Level 20)"))
        for label, detail in (("미가공 스킬 젬", "젬 레벨: 1,5"), ("미가공 스킬 젬 (20레벨)", "레벨: 12"),
                              ("가스 화살", "레벨: 15\n레벨: 16")):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, "레벨|수치"):
                items.parse(f"젬\n{label}\n--------\n{detail}")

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
        self.assertEqual(mods, {"equipment.dps": (300, 240), "equipment.pdps": (225, 180),
                                "type.ilvl": (82, 82), "equipment.total_augment_sockets": (2, 2)})
        self.assertTrue(all(item["mods"][i]["id"].startswith("explicit.") for i in item["selected"]))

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
                         [("equipment.dps", 2722.5), ("equipment.pdps", 1650)])

    def test_elemental_only_does_not_count_damage_twice(self):
        item = items.parse(BOW + "원소 피해: 10-20, 20-30\n화염 피해: 10-20\n초당 공격 횟수: 1.5")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.dps", 60)])

    def test_invalid_elemental_range_hides_only_total_dps(self):
        for damage in ("원소 피해: 10-20, ?", "원소 피해:", "화염 피해: ", "냉기 피해: " + "9" * 150,
                       "번개 피해: 1-10\n번개 피해: 2-20"):
            with self.subTest(damage=damage):
                item = items.parse(BOW + f"물리 피해: 10-20\n{damage}\n초당 공격 횟수: 1.5")
                self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.pdps", 22.5)])

    def test_missing_or_invalid_properties_and_notes_are_ignored(self):
        for body in ("물리 피해: 10-20\n아이템 레벨: 0\n홈: S ?",
                     "홈: S---S\n아이템 레벨: 80\n아이템 레벨: 81",
                     "물리 피해: 15-10\n초당 공격 횟수: 1.4\n아이템 레벨: 80x",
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
        for values in ("레벨: 16x\n퀄리티: +15.7%", "젬 레벨: ,\n퀄리티: 1,5%", "Requires:\nLevel: 84",
                       " 요구 사항:\n 레벨: 84"):
            with self.subTest(values=values):
                item = items.parse(gem + values)
                self.assertEqual((item["level"], item["quality"]), (None, None))

    def test_grouped_stack_size_still_uses_current_count(self):
        for count in ("1,234", "1\u00a0234"):
            item = items.parse(f"화폐\n신성한 오브\n--------\n중첩 개수: {count}/5,000")
            self.assertEqual(item["stack"], 1234)

    def test_unreadable_stack_is_not_quoted_as_one(self):
        orb = "화폐\n신성한 오브\n--------\n"
        self.assertEqual(items.parse(orb)["stack"], 1)
        for count in ("0/10", "1,23/10", "4.5/10", "?/10", "2%", "2/0", "2/3x", "1,000,001"):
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

    def test_equipment_named_after_a_rune_is_not_currency(self):
        item = items.parse("아이템 종류: 반지\n아이템 희귀도: 희귀\n상위 철 룬\n황금 반지\n--------\n아이템 레벨: 77")
        self.assertEqual((item["rarity"], item["base"]), ("Rare", "Gold Ring"))
        self.assertEqual(item["mods"][0]["roll"], 77)
        magic = items.parse("마법\n루비 반지 철 룬\n--------\n아이템 레벨: 51")
        self.assertEqual((magic["rarity"], magic["base"]), ("Magic", "Ruby Ring"))
        with self.assertRaises(ValueError):
            items.parse("고유\n상위 철 룬\n황금 반지\n--------\n아이템 레벨: 77")

    def test_quality_prefixes_keep_the_catalog_name(self):
        for text, base in (("젬\n상급 가스 화살", "가스 화살"), ("일반\n특출난 황금 반지", "황금 반지"),
                           ("희귀\n활의 불꽃\n상급 조잡한 활", "조잡한 활"), ("고유\n헤드헌터\n상급 무거운 허리띠", "무거운 허리띠"),
                           ("일반\n특출난 베리시움", "특출난 베리시움")):
            item = items.parse(text + "\n--------\n퀄리티: +20%")
            self.assertEqual(item["baseLabel"], base)

    def test_tier_and_space_padded_item_markers(self):
        for marker in ("미확인(등급 2)", " 미확인 (등급 2)", "Unidentified(Tier 2)"):
            with self.subTest(marker=marker), self.assertRaises(ValueError):
                items.parse(BOW + marker)
        for marker in ("타락 ", " 두 번 타락", "Corrupted "):
            self.assertTrue(items.parse(BOW + marker + "\n--------\n다른 설명")["corrupted"])
