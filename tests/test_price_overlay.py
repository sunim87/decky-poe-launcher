import asyncio
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock
import unittest
from unittest.mock import AsyncMock, Mock, call, patch

from price_check import active_game, CaptureExpired, Overlay, economy, items, trade
from main import Plugin

RING = """아이템 종류: 반지
아이템 희귀도: 희귀
유저가 붙인 임의 이름
황금 반지
--------
아이템 레벨: 82
--------
생명력 최대치 +100
화염 저항 +39%
마나 최대치 +40 (고정)
알 수 없는 옵션 +99
--------
메모: 보내지 말아야 하는 정보"""
CURRENCY = "아이템 종류: 중첩 가능 화폐\n아이템 희귀도: 화폐\n신성한 오브\n--------\n중첩 개수: 3/10"


class ItemTests(unittest.TestCase):
    def test_ambiguous_translations_keep_the_official_korean_type(self):
        for base in ("방벽 거대 방패", "룬벼림 방벽 거대 방패", "재껍질 부적", "팽팽한 석궁"):
            for header in (f"일반\n{base}", f"마법\n튼튼한 {base}", f"희귀\n시험\n{base}"):
                gear = items.parse(header + "\n--------\n아이템 레벨: 82")
                self.assertEqual(json.loads(trade.query(gear, [], "kakao"))["query"]["type"], base)
                with self.assertRaisesRegex(ValueError, "영문 기본형"):
                    trade.query(gear, [], "global")

    def test_localized_bow_and_unique_trade_types(self):
        for label in ("치명타 명중 확률", "[Critical|치명타 명중] 확률"):
            bow = items.parse("희귀\n테스트\n이중시위 활\n--------\n"+label+": 5.25%")
            self.assertEqual([(m["id"],m["roll"]) for m in bow["mods"]],[("equipment.crit",5.25)])
        unique = items.parse("고유\n성벽 랩터\n팽팽한 석궁\n--------\n아이템 레벨: 80")
        self.assertEqual(json.loads(trade.query(unique, [], "global"))["query"]["type"],"Tense Crossbow")
        self.assertEqual(json.loads(trade.query(unique, [], "kakao"))["query"]["type"],"팽팽한 석궁")
        self.assertEqual(items.catalog()["UNIQUE"]["도로의 전사"], "The Road Warrior")

    def test_minimum_preserves_fractional_regeneration_and_dps(self):
        item = items.parse("희귀\n테스트\n이중시위 활\n--------\n물리 피해: 10-20\n초당 공격 횟수: 1.54\n"
                           "--------\n1초마다 생명력 1.5 재생\n화염 저항 +39%")
        self.assertEqual([m["minimum"] for m in item["mods"]], [1.2, 31, 31, 18.48, 18.48, 1.23])
        q = json.loads(trade.query(item, item["selected"], "kakao"))["query"]
        self.assertEqual(q["stats"][0]["filters"][0]["value"], {"min": 1.2})

    def test_korean_rare_private_and_option_selection(self):
        item = items.parse(RING.replace("\n", "\r\n"))
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual(item["mods"][0]["minimum"], 80)
        self.assertEqual(item["mods"][1]["minimum"], 31)
        self.assertEqual(item["mods"][2]["id"].split(".")[0], "implicit")
        q = json.loads(trade.query(item, [1], "global"))["query"]
        self.assertNotIn("name", q)
        self.assertNotIn("메모", str(item))
        self.assertEqual(q["type"], "Gold Ring")
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "explicit.stat_3372524247", "value": {"min": 31}}])
        self.assertTrue(str(q).isascii())
        kr = json.loads(trade.query(item, [1], "kakao"))["query"]
        self.assertEqual(kr, {**q, "type": "황금 반지"})

    def test_currency_and_unique(self):
        self.assertEqual(items.parse(CURRENCY)["stack"], 3)
        item = items.parse("아이템 희귀도: 고유\n헤드헌터\n무거운 허리띠\n--------\n타락")
        q = json.loads(trade.query(item, [], "global"))["query"]
        self.assertEqual((q["name"], q["type"]), ("Headhunter", "Heavy Belt"))
        kr = json.loads(trade.query(item, [], "kakao"))["query"]
        self.assertEqual(kr, {**q, "name": "헤드헌터", "type": "무거운 허리띠"})
        self.assertEqual(q["filters"]["misc_filters"]["filters"]["corrupted"], {"option": "true"})

    def test_other_types(self):
        normal = items.parse("아이템 희귀도: 일반\n상급 황금 반지\n--------\n아이템 레벨: 80")
        self.assertEqual(normal["base"], "Gold Ring")
        magic = items.parse("아이템 희귀도: 마법\n민첩한 루비 반지\n--------\n이동 속도 20% 증가")
        self.assertEqual(magic["base"], "Ruby Ring")
        self.assertEqual(magic["mods"][0]["minimum"], 16)
        gem = items.parse("아이템 종류: 스킬 젬\n아이템 희귀도: 젬\n미가공 스킬 젬\n--------\n레벨: 15")
        self.assertEqual(gem["base"], "Uncut Skill Gem (Level 15)")
        self.assertEqual(json.loads(trade.query(gem, [], "kakao"))["query"]["type"], "미가공 스킬 젬 (15레벨)")

    def test_unknown_items_do_not_fall_back_to_unrelated_prices(self):
        for text in ("", "복사한 문장", RING.replace("메모:", "미확인\n메모:"), RING.replace("황금 반지", "임의 반지")):
            with self.assertRaises(ValueError):
                items.parse(text)

    def test_korean_numeric_literals_and_overlapping_names(self):
        text = RING.split("생명력")[0] + "생명력 최대치 +95(90-99)\n1초마다 생명력 25 재생"
        self.assertEqual([m["minimum"] for m in items.parse(text)["mods"]], [76, 20, 82])
        gem = items.parse("아이템 희귀도: 화폐\n미가공 스킬 젬\n--------\n젬 레벨: 18\n요구사항:\n레벨: 66")
        self.assertEqual(gem["base"], "Uncut Skill Gem (Level 18)")
        self.assertEqual(items.parse("아이템 희귀도: 일반\n우수한 창\n--------\n퀄리티: +0%")["baseLabel"], "우수한 창")
        invalid = items.parse("아이템 희귀도: 고유\n가시밭\n황금 반지\n--------\n타락")
        self.assertEqual(invalid["rarity"], "Unique")
        with self.assertRaisesRegex(ValueError,"고유 이름과 기본형"):
            trade.query(invalid, [], "global")


class TradeTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(trade, "_guard", trade.TradeLimits()))
        trade._WAIT.clear()
        trade._listings.cache_clear()
        self.addCleanup(trade._WAIT.clear)
        self.addCleanup(trade._listings.cache_clear)
        self.item = items.parse(RING)

    @patch("price_check.trade._request")
    def test_single_batch_median_by_unit_and_cache(self, get):
        get.side_effect = [{"id": "x" * 234, "total": 1234, "result": [f"abc{i}" for i in range(30)]}, {"result": [
            {"listing": {"account": "PRIVATE", "price": {"currency": c, "amount": n}}}
            for c, n in [("exalted", 1), ("exalted", 3), ("divine", 1), ("chaos", -2), ("chaos", True)]]}]
        with patch("price_check.trade.monotonic", return_value=100), patch("price_check.trade.time", side_effect=[123, 456]):
            reply = trade.price(self.item, "Standard", [0, 1], "global")
            self.assertEqual(reply["checkedAt"], 123)
            self.assertEqual(reply["matches"], 1234)
            self.assertEqual(reply, trade.price(self.item, "Standard", [1, 0], "global"))
            minimums = [m["minimum"] for m in self.item["mods"]]
            minimums[0] = float(minimums[0])
            self.assertEqual(reply, trade.price(self.item, "Standard", [0, 1], "global", minimums))
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.args[1].count("abc"), 10)
        self.assertNotIn("PRIVATE", str(reply))
        self.assertEqual(len(reply["rows"]), 3)
        self.assertEqual([g["median"] for g in reply["groups"]], [2, 1])

    @patch("price_check.trade._request")
    @patch("price_check.trade.monotonic", return_value=100)
    def test_reordered_item_lines_share_prices_only_for_the_same_stat_thresholds(self, clock, get):
        get.side_effect = [{"id": "q", "result": ["a"]}, {"result": [
            {"id": "a", "listing": {"price": {"currency": "chaos", "amount": 12}}}]}, {"result": []}]
        reordered = items.parse(RING.replace("생명력 최대치 +100\n화염 저항 +39%", "화염 저항 +39%\n생명력 최대치 +100"))
        self.assertNotEqual(self.item["mods"][0]["id"], reordered["mods"][0]["id"])
        thresholds = [m["minimum"] for m in self.item["mods"]]
        thresholds[:2] = [75, 28]
        first = trade.price(self.item, "Standard", [0, 1], "global", thresholds)
        thresholds[:2] = [28, 75]
        self.assertEqual(trade.price(reordered, "Standard", [0, 1], "global", thresholds), first)
        self.assertEqual(get.call_count, 2)
        clock.return_value += 4
        thresholds[0] = 27
        self.assertEqual(trade.price(reordered, "Standard", [0, 1], "global", thresholds)["rows"], [])
        self.assertEqual(get.call_count, 3)

    @patch("price_check.trade._request")
    @patch("price_check.trade.monotonic", return_value=179.95)
    def test_trade_cache_lifetime_starts_at_fetch_and_does_not_extend_on_hits(self, clock, get):
        get.side_effect = [{"id": "q", "result": ["a"]}, {"result": [
            {"id": "a", "listing": {"price": {"currency": "divine", "amount": 2}}}]},
            {"result": [], "total": 0}]
        quote = trade.price(self.item, "Standard", [], "global")
        self.assertEqual(quote["rows"][0]["amount"], 2)
        for instant in (180.05, 359.9):
            clock.return_value = instant
            self.assertEqual(trade.price(self.item, "Standard", [], "global"), quote)
        self.assertEqual(get.call_count, 2)
        clock.return_value = 359.95
        self.assertEqual(trade.price(self.item, "Standard", [], "global")["rows"], [])
        self.assertEqual(get.call_count, 3)

    @patch("price_check.trade._request")
    @patch("price_check.trade.monotonic", return_value=100)
    def test_listing_cache_evicts_least_recently_used_entry_after_twelve(self, clock, get):
        get.return_value = {"result": []}
        for key in range(12):
            trade._listings("global", "Standard", str(key))
            clock.return_value += 4
        for key in (0, 12, 0):
            trade._listings("global", "Standard", str(key))
            clock.return_value += 4
        self.assertEqual(get.call_count, 13)
        trade._listings("global", "Standard", "1")
        self.assertEqual(get.call_count, 14)

    @patch("price_check.trade._request")
    def test_tiered_currency_labels_stay_separate_and_unknown_codes_survive(self, get):
        codes = ["chaos", "greater-chaos", "perfect-chaos", "greater-exalted", "perfect-regal",
                 "annul", "gcp", "future-orb"]
        get.side_effect = [{"id": "q", "result": list("abcdefgh")}, {"result": [
            {"listing": {"price": {"currency": code, "amount": 1}}} for code in codes]}]
        labels = ["카오스 오브", "상위 카오스 오브", "완벽한 카오스 오브", "상위 엑잘티드 오브", "완벽한 제왕의 오브",
                  "소멸의 오브", "세공사의 프리즘", "future-orb"]
        quote = trade.price(self.item, "Standard", [], "global")
        for key in ("groups", "rows"):
            self.assertEqual([row["currency"] for row in quote[key]], labels)
        self.assertEqual(get.call_count, 2)

    @patch("price_check.trade._request")
    def test_invalid_match_count_is_omitted(self, get):
        for i, bad in enumerate((-1, 2**60, True, "account", {"query": "private"}, None)):
            get.return_value = {"total": bad, "result": []}
            trade._WAIT.clear()
            self.assertIsNone(trade._listings("global", "Standard", str(i))["matches"])

    @patch("price_check.trade._request")
    def test_repeated_listing_does_not_skew_low_or_median(self, get):
        get.side_effect = [{"id": "q", "result": ["a"] * 10 + ["b", "c"]}, {"result": [
            {"id": ident, "listing": {"price": {"currency": "chaos", "amount": n}}}
            for ident, n in [("a", 1), ("a", 1), ("b", 5), ("c", 5)]]}]
        reply = trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(reply["groups"], [dict(currency="카오스 오브", low=1, count=3, median=5)])
        self.assertIn("fetch/a,b,c?", get.call_args.args[1])

    @patch("price_check.trade._request")
    def test_same_seller_and_price_have_a_separate_median_without_seller_data(self, get):
        offers = [("PRIVATE#1234", "chaos", 1), ("PRIVATE#1234", "chaos", 1.0),
                  ("PRIVATE#1234", "chaos", 1), ("PRIVATE#5678", "chaos", 1),
                  ("PRIVATE#1234", "chaos", 7), ("PRIVATE#9999", "chaos", 8),
                  ("PRIVATE#1234", "divine", 1)]
        ids = [str(i) for i in range(len(offers))]
        get.side_effect = [{"id": "q", "result": ids}, {"result": [
            {"id": ident, "listing": {"account": {"name": seller}, "price": {"currency": unit, "amount": n}}}
            for ident, (seller, unit, n) in zip(ids, offers)]}]
        with patch("price_check.trade.monotonic", return_value=100):
            reply = trade.price(self.item, "Standard", [], "kakao")
            self.assertEqual(reply, trade.price(self.item, "Standard", [], "kakao"))
        self.assertEqual(get.call_count, 2)
        self.assertEqual(len(reply["rows"]), 7)
        self.assertNotIn("PRIVATE", str(reply))
        self.assertEqual(reply["groups"], [
            dict(currency="카오스 오브", count=6, low=1, median=1, distinctCount=4, distinctMedian=4, singleSellerCount=4, sellerCount=3),
            dict(currency="신성한 오브", count=1, low=1, median=1)])

    @patch("price_check.trade._request")
    @patch("price_check.trade.time", return_value=1767312000)
    def test_recent_subset_recomputes_median_at_fetch_time(self, now, get):
        rows = [("2025-12-31T23:59:59Z", 1), ("2026-01-01T00:00:00Z", 1),
                ("2026-01-01T00:01:00Z", 7), ("2026-01-02T00:00:01Z", 20), (None, 100)]
        get.side_effect = [{"id": "q", "result": list("abcde")}, {"result": [
            {"listing": {"indexed": stamp, "account": {"name": "PRIVATE"},
                         "price": {"currency": "chaos", "amount": amount}}}
            for stamp, amount in rows]}]
        reply = trade.price(self.item, "Standard", [], "global")
        self.assertEqual(reply["groups"][0]["count"], 5)
        self.assertEqual(reply["groups"][0]["singleSellerCount"], 5)
        self.assertEqual(reply["recent"]["groups"], [dict(currency="카오스 오브", count=2, low=1, median=4, sellerCount=1)])
        self.assertEqual([r["amount"] for r in reply["recent"]["rows"]], [1, 7])
        self.assertNotIn("PRIVATE", str(reply))
        self.assertEqual(get.call_count, 2)

    @patch("price_check.trade._request")
    def test_unverified_sellers_are_never_grouped(self, get):
        names = [None, "", " ", [], {}, True, "bad\nname", "x" * 129]
        get.side_effect = [{"id": "q", "result": list("abcdefgh")}, {"result": [
            {"listing": {"account": {"name": name}, "price": {"currency": "chaos", "amount": 1}}}
            for name in names]}]
        reply = trade.price(self.item, "Standard", [], "global")
        self.assertEqual(reply["groups"], [dict(currency="카오스 오브", count=8, low=1, median=1)])

    @patch("price_check.trade._request")
    def test_gaps_and_invalid_ids_do_not_hide_other_valid_listings(self, get):
        get.side_effect = [
            {"id": "q", "result": [None, "a", "bad/path", "b", "b", [], "c"], "total": 3},
            {"result": [None, {"id": "b", "listing": {"price": {"currency": "chaos", "amount": 4}}},
                        {"id": "bad/path", "listing": {"price": {"currency": "chaos", "amount": 1}}},
                        {"id": "c", "listing": {"price": {"currency": "chaos", "amount": 6}}}]},
        ]
        quote = trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(quote["groups"], [dict(currency="카오스 오브", count=2, low=4, median=5)])
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.args[1], "fetch/a,b,c?query=q&realm=poe2")

    @patch("price_check.trade._request")
    def test_invalid_search_key_or_listing_id_never_fetched(self, get):
        for i, (key, ident) in enumerate((("q", []), ("q", "a/b"), ("\ud800", "id"))):
            trade._WAIT.clear()
            get.return_value = {"id": key, "result": [ident]}
            with self.assertRaisesRegex(ValueError, "응답"):
                trade._listings("global", "Standard", str(i))
        self.assertEqual(get.call_count, 3)

    @patch("price_check.trade._request")
    def test_market_query_uses_only_enabled_stats_and_custom_minimums(self, get):
        get.return_value = {"result": []}
        item = items.parse("희귀\n테스트\n이중시위 활\n--------\n물리 피해: 50-100\n초당 공격 횟수: 1.6\n"
                           "홈: S S\n아이템 레벨: 83\n--------\n힘 +30\n민첩 +25")
        limits = {"type.ilvl": 80, "equipment.total_augment_sockets": 1, "equipment.dps": 104.5,
                  "equipment.pdps": 95, "pseudo.pseudo_total_attributes": 52}
        active = [i for i, m in enumerate(item["mods"]) if m["id"] in limits]
        minimums = [limits.get(m["id"], m["minimum"]) for m in item["mods"]]
        for market in ("global", "kakao"):
            trade.price(item, "Standard", active, market, minimums)
            q = json.loads(get.call_args.args[2])["query"]
            self.assertEqual(q["stats"][0]["filters"], [{"id": "pseudo.pseudo_total_attributes", "value": {"min": 52}}])
            self.assertEqual(q["filters"]["type_filters"]["filters"]["ilvl"], {"min": 80})
            self.assertEqual(q["filters"]["equipment_filters"]["filters"], {
                "dps": {"min": 104.5}, "pdps": {"min": 95}, "total_augment_sockets": {"min": 1}})
        original = json.loads(trade.query(item, [], "kakao"))["query"]
        self.assertNotIn("equipment_filters", original["filters"])
        self.assertNotIn("ilvl", original["filters"]["type_filters"]["filters"])

    def test_gem_sockets_do_not_override_gem_level(self):
        item = items.parse("젬\n가스 화살\n--------\n레벨: 16\n퀄리티: +15%\n홈: S S S")
        q = json.loads(trade.query(item, [0], "kakao", [2]))["query"]
        misc = q["filters"]["misc_filters"]["filters"]
        self.assertEqual(misc["gem_sockets"], {"min": 2})
        self.assertEqual(misc["gem_level"], {"min": 16, "max": 16})
        self.assertEqual(q["filters"]["type_filters"]["filters"]["quality"], {"min": 15, "max": 15})
        self.assertFalse(q["stats"][0]["filters"])

    @patch("price_check.trade._request")
    def test_listing_time_is_numeric_and_seller_data_is_not_retained(self, get):
        get.side_effect = [{"id": "q", "result": list("abcdefghi")}, {"result": [
            {"listing": {"indexed": stamp, "account": "PRIVATE", "price": {"amount": 3, "currency": "divine"}}}
            for stamp in ("2026-01-01T00:00:00Z", "2026-01-01T09:00:00+09:00", "2026-01-01T00:00:00.123Z",
                          None, "PRIVATE", "2026-02-30T10:00:00Z", "0001-01-01T00:00:00Z",
                          "2026-01-01_00:00:00Z", "2026-01-01T09:00:00+09:60")]}]
        result = trade.price(self.item, "Standard", [], "global")
        self.assertEqual([p.get("indexed") for p in result["rows"]], [1767225600, 1767225600, 1767225600.123] + [None] * 6)
        self.assertNotIn("PRIVATE", str(result))

    @patch("price_check.trade._request")
    def test_other_league_prices_never_mix_with_current_prices(self, get):
        get.side_effect = [{"result": list("abcde"), "id": "q", "total": 5}, {"result": [
            {"id": key, "item": {"league": league}, "listing": {"price": {"currency": "divine", "amount": amount}}}
            for key, league, amount in [("a", "Hardcore", 1), ("b", "Season X", 1), ("c", "Standard", 5),
                                        ("d", "스탠다드", 7)]] + [
            {"listing": {"price": {"currency": "divine", "amount": 9}}}]}]
        quote = trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(quote["groups"], [dict(currency="신성한 오브", count=3, low=5, median=7)])
        self.assertEqual(quote["matches"], 5)
        self.assertEqual(get.call_count, 2)

    @patch("price_check.trade._request")
    def test_wrong_league_only_is_not_cached_as_no_results(self, get):
        result = {"result": ["a"], "id": "q"}
        get.side_effect = [result, {"result": [
            {"id": "a", "item": {"league": "Hardcore"}, "listing": {"price": {"currency": "chaos", "amount": 1}}}
        ]}, result, {"result": [
            {"id": "a", "item": {"league": "Standard"}, "listing": {"price": {"currency": "chaos", "amount": 20}}}
        ]}]
        with patch("price_check.trade.monotonic", return_value=100) as clock:
            with self.assertRaisesRegex(ValueError, "리그"):
                trade.price(self.item, "Standard", [], "global")
            self.assertEqual(get.call_count, 2)
            clock.return_value += 4
            self.assertEqual(trade.price(self.item, "Standard", [], "global")["rows"][0]["amount"], 20)
        self.assertEqual(get.call_count, 4)

    @patch("price_check.trade._request")
    def test_no_hidden_retries_or_league_switches(self, get):
        get.return_value = {"result": []}
        with patch("price_check.trade.monotonic", return_value=1234):
            self.assertEqual(trade.price(self.item, "Standard", [1], "global")["rows"], [])
            with self.assertRaisesRegex(economy.RetryLater, "3초") as raised:
                trade.price(self.item, "Standard", [], "global")
            self.assertEqual(raised.exception.retry_after, 3)
        self.assertEqual(get.call_count, 1)

    @patch("price_check.trade.HTTPSConnection")
    def test_market_is_pinned_for_fetch_and_cache(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 200
        response.getheader.side_effect = lambda key, default: default
        search = b'{"id":"q","result":["a"]}'
        priced = b'{"result":[{"id":"a","listing":{"price":{"currency":"chaos","amount":3}}}]}'
        response.read.side_effect = [search, priced, search, priced]
        for market in ("kakao", "global", "kakao"):
            trade._listings(market, "Standard", "{}")
        self.assertEqual([c.args[0] for c in constructor.call_args_list],
                         ["poe.kakaogames.com"] * 2 + ["www.pathofexile.com"] * 2)
        self.assertEqual([c.args[0] for c in constructor.return_value.request.call_args_list], ["POST", "GET"] * 2)

    @patch("price_check.trade.HTTPSConnection")
    def test_last_search_can_still_fetch_and_cache_its_price(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 200
        headers = {"X-Rate-Limit-Ip": "5:10:60", "X-Rate-Limit-Ip-State": "5:10:0"}
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        response.read.side_effect = [b'{"id":"q","result":["a"]}',
            b'{"result":[{"id":"a","listing":{"price":{"currency":"chaos","amount":3}}}]}', b'{"result":[]}']
        with patch("price_check.trade.monotonic", return_value=100) as clock:
            result = trade.price(self.item, "Standard", [], "global")
            self.assertEqual(result["rows"][0]["amount"], 3)
            self.assertEqual(result["rateLimit"]["remaining"],0)
            self.assertEqual(result["rateLimit"]["seconds"],10)
            with self.assertRaisesRegex(economy.RetryLater, "11초") as raised:
                trade.price(self.item, "Standard", [0], "global")
            self.assertEqual(raised.exception.retry_after, 11)
            clock.return_value = 105
            self.assertEqual(trade.price(self.item, "Standard", [], "global"), result)
            with self.assertRaisesRegex(economy.RetryLater, "6초") as raised:
                trade.price(self.item, "Standard", [0], "global")
            self.assertEqual(raised.exception.retry_after, 6)
            self.assertEqual(constructor.call_count, 2)
            clock.return_value = 111
            self.assertEqual(trade.price(self.item, "Standard", [0], "global")["rows"], [])
        self.assertEqual(constructor.call_count, 3)

    @patch("price_check.trade.HTTPSConnection")
    @patch("price_check.trade.monotonic", return_value=100)
    def test_short_retry_after_includes_local_search_interval(self, clock, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 429
        response.getheader.side_effect = lambda name, default: {"Retry-After": "1"}.get(name, default)
        for now, delay in ((100, 3), (102.2, 1)):
            clock.return_value = now
            with self.assertRaisesRegex(economy.RetryLater, f"{delay}초") as raised:
                trade.price(self.item, "Standard", [], "global")
            self.assertEqual(raised.exception.retry_after, delay)
            self.assertNotIn("초", raised.exception.message)
        constructor.assert_called_once()

    @patch("price_check.trade.HTTPSConnection")
    def test_network_errors_and_backoff(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 429
        response.getheader.side_effect = lambda name, default: {"Retry-After": "150"}.get(name, default)
        with self.assertRaisesRegex(economy.RetryLater, "한도.*151초") as raised:
            trade.price(self.item, "Standard", [], "global")
        self.assertEqual(raised.exception.retry_after, 151)
        with self.assertRaisesRegex(ValueError, "조회 간격"):
            trade.price(self.item, "Standard", [0], "global")
        self.assertEqual(constructor.call_count, 1)
        constructor.return_value.close.assert_called_once()
        self.assertNotIn("Cookie", constructor.return_value.request.call_args.kwargs["headers"])

    @patch("price_check.trade.monotonic", return_value=100)
    @patch("price_check.trade.HTTPSConnection")
    def test_service_busy_honors_date_and_preserves_other_market(self, constructor, clock):
        response = constructor.return_value.getresponse.return_value
        response.status = 503
        headers = {"Retry-After": "Wed, 21 Oct 2015 07:30:00 GMT", "Date": "Wed, 21 Oct 2015 07:28:00 GMT"}
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        with self.assertRaisesRegex(economy.RetryLater, "503.*121초") as raised:
            trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(raised.exception.retry_after, 121)
        clock.return_value += 90
        with self.assertRaisesRegex(economy.RetryLater, "31초") as raised:
            trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(raised.exception.retry_after, 31)
        trade._guard.check("global", clock.return_value, "search", "fetch")
        self.assertNotIn("global", trade._WAIT)
        constructor.assert_called_once()

    @patch("price_check.trade.HTTPSConnection")
    def test_invalid_selection_never_triggers_search(self, constructor):
        for market in ("auto", "example.com", None, []):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", [], market)
        with patch("price_check.trade.leagues") as leagues:
            for league in ("", " ", "X" * 81, "a\nb"):
                with self.assertRaisesRegex(ValueError, "리그"):
                    trade.price(self.item, league, [], "global")
            leagues.assert_not_called()
        for selected in (["explicit.stat_1"], [0, 0], [-1], [23], [False], None):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", selected, "global")
        defaults = [m["minimum"] for m in self.item["mods"]]
        for invalid in ([], {}, [0], *([v, *defaults[1:]] for v in ("43", True, -4, 0, 101, float("nan"), float("inf"))),
                        [*defaults[:-1], 80.5]):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", [0], "kakao", invalid)
        constructor.assert_not_called()

    @patch("price_check.economy.leagues", side_effect=ValueError("network error"))
    @patch("price_check.trade.leagues", return_value={"Verified Season": "Verified Season"})
    @patch("price_check.trade._request", return_value={"result": []})
    def test_exchange_outage_does_not_redirect_a_verified_trade_league(self, request, official, ninja):
        trade.price(self.item, "Verified Season", [], "global")
        self.assertIn("Verified%20Season", request.call_args.args[1])
        with self.assertRaises(ValueError):
            trade.price(self.item, "Unknown", [], "global")
        official.assert_called_with("global")
        ninja.assert_not_called()
        request.assert_called_once()


class HandoffTests(unittest.TestCase):
    def test_default_options_fit_even_with_multiple_trade_ids(self):
        text = ("아이템 종류: 장갑\n희귀\n시험 손길\n찢긴 장갑\n--------\n아이템 레벨: 81\n--------\n"
                "주문 피해 23% 증폭\n모든 능력치 +10\n--------\n타락\n복제됨")
        with patch("price_check.active_game", return_value=(123, b"live", "kakao")), \
                patch("price_check.capture.capture_item", return_value=text):
            for market in ("kakao", "global"):
                item = Overlay(Path(".")).capture(market)["item"]
                self.assertEqual(item["selected"], [0])
                self.assertEqual(item["mods"][1]["label"], "모든 능력치 +10")
                for selected in (item["selected"], item["most"]):
                    query = json.loads(trade.query(item, selected, market))["query"]
                    self.assertLessEqual(trade._complexity(query), 15)
                with self.assertRaisesRegex(ValueError, "여러 조건"):
                    trade.query(item, [0, 1], market)

    def test_recommended_options_still_fit_with_listing_filters(self):
        text = RING.partition("생명력")[0] + "\n".join(("생명력 최대치 +80", "마나 최대치 +50", "화염 저항 +30%", "냉기 저항 +30%", "번개 저항 +30%",
                                       "카오스 저항 +20%", "힘 +20", "민첩 +20", "지능 +20", "발견하는 아이템 희귀도 14% 증가"))
        chosen = [dict(currency="chaos"), dict(period="1day"), dict(collapse=True), dict(feeMax=1000)]
        with patch("price_check.active_game", return_value=(123, b"live", "kakao")), \
                patch("price_check.capture.capture_item", return_value=text):
            item = Overlay(Path(".")).capture()["item"]
        sizes = []
        for count in range(5):
            most = item["mostFiltered"][count - 1] if count else item["most"]
            options = {key: value for option in chosen[:count] for key, value in option.items()}
            with self.subTest(count=count), patch.object(trade, "_listings", return_value={}) as listings:
                trade.price(item, "Standard", most, "kakao", options=options)
                listings.assert_called_once()
            sizes.append(len(most))
        self.assertEqual(sizes, sorted(sizes, reverse=True))
        self.assertLess(sizes[1], sizes[0])

    @patch("price_check.time")
    @patch("price_check.capture.capture_item", return_value=RING)
    @patch("price_check.trade.price", return_value={"rows": []})
    @patch("price_check.active_game", return_value=(123, b"old", "kakao"))
    def test_suspend_expires_capture_before_or_during_lookup(self, game, price, capture, clock):
        clock.monotonic.return_value = 50
        clock.time.return_value = 1000.125
        for times in ([50, 50.25, 350], [50, 50.25, 51, 350]):
            clock.clock_gettime.side_effect = times
            overlay = Overlay(Path("."))
            item = overlay.capture()
            self.assertEqual(item["expiresAt"], 1300.125)
            with self.assertRaisesRegex(ValueError, "만료"):
                overlay.lookup(item["serial"], "Standard", [])
            self.assertIsNone(overlay.current)
        price.assert_called_once()
        clock.clock_gettime.assert_called_with(clock.CLOCK_BOOTTIME)

    @patch("price_check.monotonic", side_effect=[25, 326])
    @patch("price_check.active_game", return_value=(123, b"live", "global"))
    @patch("price_check.capture.capture_item", return_value=RING)
    def test_suspend_during_copy_never_renews_the_capture(self, capture, game, clock):
        overlay = Overlay(Path("."))
        with self.assertRaises(CaptureExpired):
            overlay.capture()
        self.assertIsNone(overlay.current)
        capture.assert_called_once_with(123)

    @patch("price_check.is_client", return_value=True)
    def test_only_committed_live_poe2(self, client):
        with TemporaryDirectory() as tmp:
            base = Path(tmp) / "Applications/POE2-Launcher"
            folder = base / ".poe-sleep-abcd1234"
            folder.mkdir(parents=True)
            token = b"a" * 32
            (folder / "request").write_bytes(b"123 " + token)
            (folder / "ready").write_bytes(token)
            info = folder / "reports.json"
            def game(name):
                info.write_text(json.dumps(dict(version=1, runs=[
                    dict(id="POE2/Kakao", playing=False), dict(id=name, playing=True)])))
            game("POE1/Kakao")
            (folder / "committed").write_bytes(token)
            with patch("price_check.read_marker", side_effect=lambda p, n: p.read_bytes()[:n]), \
                    patch("price_check.Path", return_value=base):
                self.assertIsNone(active_game(base))
                client.assert_not_called()
                game("POE2/GGG")
                self.assertEqual(active_game(base), (123, token, "global"))
                game("POE2/Kakao")
                self.assertEqual(active_game(base), (123, token, "kakao"))
                other = base / ".poe-sleep-99998888"
                other.mkdir()
                for marker in ("ready", "request", "committed", "reports.json"):
                    (other / marker).write_bytes((folder / marker).read_bytes())
                game("POE2/GGG")
                self.assertIsNone(active_game(base))
                (other / "committed").write_bytes(b"")
                (folder / "ready").write_bytes(b"b" * 32)
                self.assertIsNone(active_game(base))

    @patch("price_check.capture.capture_item", return_value=RING)
    @patch("price_check.trade.price", return_value={"rows": []})
    @patch("price_check.active_game", return_value=(123, b"old", "kakao"))
    def test_game_restarted_during_lookup_discards_response(self, game, price, capture):
        overlay = Overlay(Path("."))
        item = overlay.capture()
        game.side_effect = [(123, b"old", "kakao"), (123, b"new", "global")]
        with self.assertRaisesRegex(ValueError, "만료"):
            overlay.lookup(item["serial"], "Standard", [])
        price.assert_called_once()
        self.assertIsNone(overlay.current)

    @patch("price_check.capture.capture_item", return_value=RING)
    @patch("price_check.trade.price")
    @patch("price_check.active_game")
    def test_failed_lookup_cannot_restore_a_quote_after_the_game_has_changed(self, game, price, capture):
        live = (123, b"live", "kakao")
        for error in (ValueError("거래소 오류"), economy.RetryLater("한도 초과", 60)):
            with self.subTest(error=error):
                overlay = Overlay(Path("."))
                game.side_effect = [live, live, live, None]
                item = overlay.capture()
                price.side_effect = error
                with self.assertRaises(CaptureExpired):
                    overlay.lookup(item["serial"], "Standard", [])
                self.assertIsNone(overlay.current)

    @patch("price_check.capture.capture_item", return_value=RING)
    @patch("price_check.active_game")
    def test_no_key_without_poe2_no_reuse_after_exit(self, game, capture):
        overlay = Overlay(Path("."))
        game.return_value = None
        self.assertTrue(overlay.capture()["inactive"])
        capture.assert_not_called()
        with self.assertRaisesRegex(ValueError, "거래소"):
            overlay.capture("example.com")
        capture.assert_not_called()
        game.return_value = (2048, b"a", "kakao")
        result = overlay.capture()
        capture.assert_called_once_with(2048)
        game.return_value = (2048, b"b", "kakao")
        with self.assertRaisesRegex(ValueError, "만료"):
            overlay.lookup(result["serial"], "Standard", [])

    @patch("price_check.capture.capture_item", return_value=RING)
    @patch("price_check.trade.price")
    @patch("price_check.active_game")
    def test_auto_and_manual_markets(self, game, price, capture):
        overlay = Overlay(Path("."))
        for service, other in (("global", "kakao"), ("kakao", "global")):
            game.return_value = (2048, b"a", service)
            for mode, expected in (("auto", service), (other, other)):
                data = overlay.capture(mode)
                self.assertEqual(data["market"], expected)
                for selected, limits in (([0], None), ([], None), ([1], [m["roll"] for m in data["item"]["mods"]])):
                    overlay.lookup(data["serial"], "Standard", selected, limits)
                    price.assert_called_with(data["item"], "Standard", selected, expected, limits, estimate=False, broader=False, options=None)
                overlay.lookup(data["serial"], "Standard", [], options={"currency":"divine"})
                self.assertEqual(price.call_args.kwargs["options"],{"currency":"divine"})
            game.return_value = (2048, b"a", other)
            with self.assertRaisesRegex(ValueError, "만료"):
                overlay.lookup(data["serial"], "Standard", [])


class PluginTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_copy_logs_one_fixed_word_and_the_next_press_recovers(self):
        from price_check import capture
        plugin = Plugin()
        plugin.price_lock, plugin.overlay = Lock(), Overlay(None)
        good = subprocess.CompletedProcess([], 0, RING.encode())
        late = subprocess.CompletedProcess([], 40 + capture._REASONS.index("relay-late"), RING.encode())
        decky = Mock()
        with patch.dict(sys.modules, decky=decky), patch("price_check.active_game", return_value=(321, b"token", "kakao")), \
                patch("price_check.capture.subprocess.run", side_effect=[good, good, late, good]) as run:
            first, second = await plugin.price_check_capture(), await plugin.price_check_capture()
            self.assertEqual(first["item"], second["item"])
            decky.logger.warning.assert_not_called()
            self.assertEqual(await plugin.price_check_capture(), {"error": capture._COPY})
            self.assertEqual(run.call_count, 3)  # No automatic second attempt.
            self.assertEqual(decky.mock_calls, [call.logger.warning("Item copy failed: %s", "relay-late")])
            self.assertIsNone(plugin.overlay.current)
            self.assertTrue((await plugin.price_check_quote(second["serial"], "Standard", []))["captureExpired"])
            last = await plugin.price_check_capture()
            self.assertEqual(last["item"], first["item"])
            self.assertGreater(last["serial"], second["serial"])

    @patch("price_check.active_game",return_value=(321,b"test","global"))
    @patch("price_check.capture.capture_item",return_value=CURRENCY)
    async def test_advanced_capture_requires_explicit_opt_in(self, copy, _active):
        from price_check import Overlay
        plugin = Plugin()
        await plugin._main()
        plugin.overlay = Overlay(None)
        self.assertIn("error",await plugin.price_check_capture("auto","false"))
        copy.assert_not_called()
        self.assertIn("item",await plugin.price_check_capture("kakao",True))
        copy.assert_called_once_with(321,advanced=True)

    async def test_official_options_pass_through_existing_price_lock(self):
        plugin=Plugin()
        await plugin._main()
        plugin.overlay=Mock()
        plugin.overlay.lookup.return_value={"rows":[]}
        opts={"currency":"divine","period":"3days","collapse":True}
        self.assertEqual(await plugin.price_check_quote(7,"Standard",[],[],False,True,opts),{"rows":[]})
        plugin.overlay.lookup.assert_called_once_with(7,"Standard",[],[],False,True,opts)

    async def test_retry_delay_reaches_the_price_modal(self):
        plugin = Plugin()
        await plugin._main()
        plugin.overlay = Mock()
        with patch.object(economy, "time", return_value=1000):
            plugin.overlay.lookup.side_effect = economy.RetryLater("거래소 조회 제한", 2.3)
        self.assertEqual(await plugin.price_check_quote(1, "Standard", []),
                         {"error": "거래소 조회 제한", "retryAfter": 3, "retryAt": 1003})
        plugin.overlay.lookup.side_effect = ValueError("아이템 만료")
        self.assertEqual(await plugin.price_check_quote(1, "Standard", []), {"error": "아이템 만료"})

    async def test_turning_off_cancels_queued_copy_and_search(self):
        plugin = Plugin()
        await plugin._main()
        async def disable_before_start(run):
            await plugin.price_check_bind("")
            return run()
        with patch("main.asyncio.to_thread", side_effect=disable_before_start):
            old = Mock()
            plugin.overlay = old
            await plugin.price_check_capture()
            old.capture.assert_not_called()
            plugin.overlay = old
            await plugin.price_check_quote(1, "Standard", [])
            old.lookup.assert_not_called()

    async def test_rebind_during_worker_drops_results_and_errors_but_keeps_the_league_list(self):
        plugin = Plugin()
        await plugin._main()
        plugin.overlay = Mock()

        async def rebind_before_delivery(run):
            try:
                return run()
            finally:
                plugin.overlay = Mock()

        with patch("main.asyncio.to_thread", side_effect=rebind_before_delivery):
            plugin.overlay.capture.return_value = {"item": {"label": "다른 캐릭터의 아이템"}}
            captured = await plugin.price_check_capture()
            self.assertTrue(captured.get("inactive"))
            self.assertNotIn("item", captured)
            plugin.overlay.lookup.side_effect = economy.RetryLater("이전 요청 제한", 6)
            stale = await plugin.price_check_quote(1, "Standard", [])
            self.assertTrue(stale.get("inactive"))
            self.assertNotIn("retryAfter", stale)
            with patch("price_check.trade.leagues", return_value={"Standard":"Standard"}):
                self.assertEqual(await plugin.price_check_leagues("global"),
                                 {"market":"global","choices":[{"data":"Standard","label":"Standard"}]})

    async def test_official_league_source_follows_handoff_or_manual_selection(self):
        plugin = Plugin()
        await plugin._main()
        game = (123, b"game", "kakao")
        with patch("price_check.active_game", return_value=None) as active, \
                patch("price_check.trade.leagues", return_value={"Standard": "스탠다드"}) as leagues:
            for mode in ("auto", [], "unknown"):
                self.assertIn("error", await plugin.price_check_leagues(mode))
            leagues.assert_not_called()
            self.assertEqual((await plugin.price_check_leagues("global"))["market"], "global")
            leagues.assert_called_once_with("global")
            active.return_value = game
            self.assertEqual((await plugin.price_check_leagues())["market"], "kakao")
            leagues.assert_called_with("kakao")
            active.side_effect = [game, None]
            self.assertIn("error", await plugin.price_check_leagues())

    async def test_cancelled_read_holds_lock_until_copy_worker_stops(self):
        plugin = Plugin()
        await plugin._main()
        release = Event()
        started = asyncio.Event()
        loop = asyncio.get_running_loop()

        def read():
            loop.call_soon_threadsafe(started.set)
            release.wait(timeout=3)

        task = asyncio.create_task(plugin._price_call(read))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            second = Mock()
            self.assertIn("조회 중", (await plugin._price_call(second))["error"])
            second.assert_not_called()
        finally:
            release.set()
        async with asyncio.timeout(2):
            while plugin.price_lock.locked():
                await asyncio.sleep(.01)
        self.assertEqual(await plugin._price_call(lambda: 42), 42)

    async def test_rebinding_never_applies_old_minimums_to_a_different_item(self):
        with patch.dict(sys.modules, decky=Mock()), patch("price_check.buttons.PricePad.select", return_value=True), \
                patch("price_check.active_game", return_value=(123, b"live", "kakao")), \
                patch("price_check.capture.capture_item", side_effect=[RING, RING.replace("황금 반지", "루비 반지")]), \
                patch("price_check.trade._request", return_value={"result": []}) as request:
            plugin = Plugin()
            await plugin._main()
            self.addAsyncCleanup(plugin._unload)
            await plugin.price_check_bind("L5")
            first = await plugin.price_check_capture("global")
            await plugin.price_check_bind("")
            await plugin.price_check_bind("R5")
            second = await plugin.price_check_capture()
            self.assertNotEqual(first["serial"], second["serial"])
            stale = await plugin.price_check_quote(first["serial"], "Standard", [0])
            self.assertIn("만료", stale["error"])
            self.assertIs(stale["captureExpired"], True)
            request.assert_not_called()

    async def test_ended_league_is_flagged_for_the_interface(self):
        plugin = Plugin()
        await plugin._main()
        trade._listings.cache_clear()
        self.addCleanup(trade._WAIT.clear)
        trade._WAIT.clear()
        with patch("price_check.trade.leagues", return_value={"New": "새 시즌"}), \
                patch.object(trade, "_guard", trade.TradeLimits()), patch.object(trade, "_request") as request:
            result = await plugin._price_call(trade._listings, "kakao", "Old", "{}", bound=False)
        self.assertTrue(result["leagueMissing"] and "없는 리그" in result["error"])
        request.assert_not_called()

    async def test_league_refused_by_the_server_keeps_its_wait(self):
        plugin = Plugin()
        await plugin._main()
        plugin.overlay = Mock()
        plugin.overlay.lookup.side_effect = trade.LeagueRejected("리그를 찾지 못했습니다.", 61, 1000)
        self.assertEqual(await plugin.price_check_quote(1, "Old", []),
                         {"error": "리그를 찾지 못했습니다.", "retryAfter": 61, "retryAt": 1061, "leagueMissing": True})

    async def test_button_messages_carry_the_selection_that_sent_them(self):
        d = Mock(emit=AsyncMock())
        with patch.dict(sys.modules, decky=d), patch("price_check.buttons.PricePad.select", return_value=True):
            plugin = Plugin()
            await plugin._main()
            self.assertTrue(await plugin.price_check_bind("L5", 1))
            old = plugin.price_pad
            self.assertTrue(await plugin.price_check_bind("R5", 2))
            await old.press("ready")
            await plugin.price_pad.press("ready")
            self.assertEqual([c.args[1:] for c in d.emit.await_args_list], [("ready", 1), ("ready", 2)])
            await plugin._unload()

    async def test_late_release_cannot_detach_a_newer_selection(self):
        with patch.dict(sys.modules, decky=Mock(emit=AsyncMock())), \
                patch("price_check.buttons.PricePad.select", return_value=True):
            plugin = Plugin()
            await plugin._main()
            self.assertTrue(await plugin.price_check_bind("", 5))  # Nothing is bound yet.
            await plugin.price_check_bind("L5", 11)
            await plugin.price_check_bind("R5", 22)
            pad, overlay = plugin.price_pad, plugin.overlay
            self.assertTrue(await plugin.price_check_bind("", 11))
            self.assertIs(plugin.price_pad, pad)
            self.assertIs(plugin.overlay, overlay)
            self.assertTrue(await plugin.price_check_bind("", 22))
            self.assertIsNone(plugin.overlay)
            # A release without a number and an unload always apply.
            for release in (lambda: plugin.price_check_bind(""), plugin._unload):
                await plugin.price_check_bind("L5", 33)
                await release()
                self.assertIsNone(plugin.price_pad)
                self.assertIsNone(plugin.overlay)

    async def test_failed_start_or_stop_never_blocks_the_next_bind(self):
        d = Mock(emit=AsyncMock())
        with patch.dict(sys.modules, decky=d), patch("price_check.buttons.PricePad") as pad:
            plugin = Plugin()
            await plugin._main()
            with patch("price_check.Overlay", side_effect=RuntimeError("mock")), self.assertRaises(RuntimeError):
                await plugin.price_check_bind("L5", 11)
            self.assertIsNone(plugin.price_pad)
            self.assertIsNone(plugin.overlay)
            pad.return_value.select.side_effect = RuntimeError("mock")
            # As for an unsupported controller, Steam Input takes over and can capture.
            self.assertIs(await plugin.price_check_bind("L5", 12), False)
            self.assertIsNotNone(plugin.overlay)
            pad.return_value.stop.side_effect = RuntimeError("mock")
            pad.return_value.select.side_effect = None
            pad.return_value.select.return_value = True
            self.assertTrue(await plugin.price_check_bind("R5", 13))
            self.assertEqual(plugin.price_generation, 13)
            await plugin._unload()
            self.assertIsNone(plugin.price_pad)
            self.assertIsNone(plugin.overlay)
            self.assertEqual(d.logger.exception.call_count, 3)

    async def test_looking_for_the_controller_again_keeps_an_open_price_window(self):
        with patch.dict(sys.modules, decky=Mock(emit=AsyncMock())), \
                patch("price_check.buttons.PricePad.select", side_effect=[False, False, RuntimeError("mock"), True, True]):
            plugin = Plugin()
            await plugin._main()
            self.assertFalse(await plugin.price_check_bind("L5", 7))
            overlay, pad = plugin.overlay, plugin.price_pad
            for found in (False, False, True):
                self.assertIs(await plugin.price_check_bind("L5", 7), found)
                self.assertIs(plugin.overlay, overlay)
                self.assertIs(plugin.price_pad, pad)
            await plugin.price_check_bind("L5", 8)
            self.assertIsNot(plugin.overlay, overlay)
            await plugin._unload()

    async def test_native_input_and_steam_fallback(self):
        d = Mock(emit=AsyncMock())
        with patch.dict(sys.modules, decky=d), patch("price_check.buttons.PricePad.select", return_value=False):
            plugin = Plugin()
            await plugin._main()
            self.assertEqual(await plugin.price_check_capture(), {"inactive": True})
            self.assertFalse(await plugin.price_check_bind("L5", 3))
            await plugin.price_pad.press("L5")
            d.emit.assert_awaited_once_with("price_check_button", "L5", 3)
            with patch("price_check.active_game", return_value=(1, b"t", "global")), \
                    patch("price_check.capture.capture_item", return_value=CURRENCY), \
                    patch("price_check.economy.quote", return_value={"total": 13}) as quote:
                result = await plugin.price_check_capture("kakao")
                self.assertEqual(result["market"], "kakao")
                with patch.object(trade, "_request", return_value={"result":[], "total":0}) as search:
                    trade._listings.cache_clear()
                    self.addCleanup(trade._listings.cache_clear)
                    self.addCleanup(trade._WAIT.clear)
                    trade._WAIT.clear()
                    self.assertEqual((await plugin.price_check_quote(result["serial"], "Standard", []))["matches"],0)
                    self.assertEqual(search.call_args.args[:2], ("kakao", "search/poe2/Standard"))
                    quote.assert_not_called()
                self.assertEqual(await plugin.price_check_quote(result["serial"], "Standard", [], [], True),
                                 {"exchange": {"total": 13}})
                quote.assert_called_once_with("신성한 오브", "Standard", 3, 10)
            self.assertTrue(await plugin.price_check_bind(""))
            self.assertIsNone(plugin.price_pad)
            self.assertIsNone(plugin.overlay)
            await plugin._unload()
