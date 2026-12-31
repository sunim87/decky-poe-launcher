"""Offline regression cases for the Korean POE2 exchange overlay."""
import json
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from exiledeck import economy, trade


class EconomyTests(unittest.TestCase):
    def setUp(self):
        retry = patch.object(economy, "_retry_at", 0)
        retry.start()
        self.addCleanup(retry.stop)
        for cache in (economy._league_names, economy._prices):
            cache.cache_clear()
            self.addCleanup(cache.cache_clear)
        transport = patch.object(economy, "HTTPSConnection")
        self.addCleanup(transport.stop)
        self.connect = transport.start()
        self.conn = self.connect.return_value
        self.response = self.conn.getresponse.return_value
        self.response.status = 200
        self.leagues = {"economyLeagues": [
            {"name": "Season X", "displayName": "Different"},
            {"name": "Standard", "indexed": False}, {"name": "Hardcore"},
            {"name": "private", "isPrivate": True}, {"name": "Standard"}, None,
        ], "oldEconomyLeagues": [{"name": "Old"}]}
        self.data = {
            "core": {"primary": "divine", "rates": {"exalted": 80, "chaos": 20},
                     "items": [{"id": "divine", "name": "Divine Orb"},
                               {"id": "chaos", "name": "Chaos Orb"},
                               {"id": "exalted", "name": "Exalted Orb"}]},
            "items": [{"id": "perfect", "name": "Perfect Chaos Orb"},
                      {"id": "iron", "name": "Greater Iron Rune"}],
            "lines": [{"id": "perfect", "primaryValue": 0.5},
                      {"id": "iron", "primaryValue": 0.025},
                      {"id": "chaos", "primaryValue": 0.049}],
        }
        self.response.read.side_effect = lambda n: json.dumps(
            self.leagues if self.conn.request.call_args.args[1].endswith("index-state")
            else self.data).encode()
        clock = patch.object(economy, "monotonic", return_value=100)
        self.addCleanup(clock.stop)
        self.clock = clock.start()

    def test_league_list_and_exact_league(self):
        self.assertEqual(economy.leagues(), ["Season X", "Standard", "Hardcore"])
        for league in ("Old", "Different", "private", "Season X&item=secret", "", "standard"):
            with self.assertRaisesRegex(ValueError, "리그"):
                economy.quote("신성한 오브", league)
        self.assertEqual(self.conn.request.call_count, 1)

    @patch.object(economy, "time", side_effect=[123, 456])
    def test_quote_rates_and_stack_without_self_conversion(self, now):
        self.assertEqual(economy.quote("신성한 오브", "Standard", 3),
                         {"amount": 80, "total": 240, "currency": "엑잘티드 오브", "league": "Standard", "checkedAt": 123})
        self.assertEqual(economy.quote("엑잘티드 오브", "Standard", 8),
                         {"amount": .25, "total": 2, "currency": "카오스 오브", "league": "Standard", "checkedAt": 123})
        now.assert_called_once()
        self.assertEqual(economy.quote("Chaos Orb", "Standard")["amount"], 4)
        self.assertEqual(economy.quote("완벽한 카오스 오브", "Standard", 5)["total"], 200)
        self.assertEqual(self.conn.request.call_count, 2)

    def test_rune_category_and_private_fields_stay_local(self):
        self.assertEqual(economy.quote("상위 철 룬", "Season X", 7)["total"], 14)
        self.connect.assert_called_with("poe.ninja", timeout=4)
        request = self.conn.request.call_args
        self.assertEqual(request.args[0], "GET")
        target = urlsplit(request.args[1])
        self.assertEqual(target.path, "/poe2/api/economy/exchange/current/overview")
        self.assertEqual(parse_qs(target.query), {"league": ["Season X"], "type": ["Runes"]})
        self.assertEqual(set(request.kwargs), {"headers"})
        self.assertEqual(set(request.kwargs["headers"]), {"User-Agent"})
        self.response.read.assert_called_with(economy._LIMIT + 1)

    def test_unknown_items_or_invalid_stacks_make_no_requests(self):
        self.assertIsNone(economy.quote("희귀 반지", "Standard"))
        self.assertIsNone(economy.quote("Imaginary Rune", "Standard"))
        with self.assertRaisesRegex(ValueError, "구분"):
            economy.quote("분해의 수호하는 룬", "Standard")
        for stack in (0, False, 1.5, -1, 10**10):
            with self.assertRaisesRegex(ValueError, "중첩"):
                economy.quote("카오스 오브", "Standard", stack)
        self.connect.assert_not_called()

    def test_translations_with_non_obvious_categories(self):
        for ko, english, category in [
            ("조각된 교활함", "Carved Cunning", "Runes"),
            ("조각된 위엄", "Carved Majesty", "Runes"),
            ("조각된 장난기", "Carved Mischief", "Runes"),
            ("조각된 참을성", "Carved Tenacity", "Runes"),
            ("큰까마귀의 손길에 닿은 파편", "Raven-Touched Shard", "Runes"),
            ("보라나의 학살", "Vorana's Carnage", "Runes"),
            ("왕성한 룬", "Robust Rune", "Runes"),
            ("기계 장치의 고대 룬", "Ancient Rune of Mechanism", "Runes"),
            ("감정 주문서", "Scroll of Wisdom", "Currency"),
            ("바알 촉진시키는 주입기", "Vaal Catalysing Infuser", "Currency"),
        ]:
            self.assertEqual(economy._resolve(ko), (category, english))
            self.assertEqual(economy._resolve(english), (category, english))
        self.connect.assert_not_called()

    def test_ambiguous_quote_does_not_use_the_last_identity(self):
        self.data["items"].extend([
            {"id": "other", "name": "Greater Iron Rune"},
            {"id": "iron", "name": "Greater Iron Rune"},
            {"id": "divine", "name": "Divine Orb"},
        ])
        self.data["lines"].append({"id": "other", "primaryValue": 2})
        with self.assertRaisesRegex(ValueError, "구분"):
            economy.quote("상위 철 룬", "Standard")
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)

    def test_no_cross_league_cache_or_stale_results(self):
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)
        self.data["core"]["rates"]["exalted"] = 90
        self.assertEqual(economy.quote("신성한 오브", "Hardcore")["amount"], 90)
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)
        self.clock.return_value += 301
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 90)
        self.assertEqual(self.conn.request.call_count, 4)

    def test_thin_market_and_nonfinite_quote(self):
        self.data["lines"][0]["primaryValue"] = float("nan")
        for item in ("완벽한 카오스 오브", "빙하 룬"):
            with self.assertRaisesRegex(ValueError, "시세가 없습니다"):
                economy.quote(item, "Standard")

    @patch.object(economy, "_known", ("Season X",))
    def test_currency_respects_rate_limit_without_retrying_league(self):
        self.response.status = 429
        self.response.getheader.return_value = "120"
        item = {"rarity": "Currency", "label": "신성한 오브", "stack": 1, "mods": []}
        for now, delay in ((100, 121), (219, 2)):
            self.clock.return_value = now
            with self.assertRaisesRegex(ValueError, f"한도.*{delay}초"):
                trade.price(item, "Season X", [], "kakao")
        self.conn.request.assert_called_once()
        self.clock.return_value = 222
        self.response.status = 200
        self.assertEqual(trade.price(item, "Season X", [], "kakao")["exchange"]["amount"], 80)

    def test_malformed_response_and_timeouts_are_not_cached(self):
        self.response.read.side_effect = [b"{", b"x" * (economy._LIMIT + 1),
                                          TimeoutError("private"), b"{}"]
        for match in ("응답", "너무", "연결", "리그"):
            with self.assertRaisesRegex(ValueError, match):
                economy.leagues()
        self.assertEqual(self.conn.close.call_count, 4)
        self.response.status = 429
        with self.assertRaisesRegex(ValueError, "한도"):
            economy.leagues()
