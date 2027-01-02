"""Offline regression cases for the Korean POE2 exchange overlay."""
from fractions import Fraction
from itertools import product
import json
from math import prod
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from price_check import economy, items, trade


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
        for league in ("Old", "Different", "private", "Season X&item=secret", "", "standard", ["Standard"]):
            with self.assertRaisesRegex(ValueError, "리그"):
                economy.quote("신성한 오브", league)
        self.assertEqual(self.conn.request.call_count, 1)

    @patch.object(economy, "time", side_effect=[123, 456])
    def test_quote_rates_and_stack_without_self_conversion(self, now):
        self.assertEqual(economy.quote("신성한 오브", "Standard", 3),
                         {"amount": 80, "total": 240, "currency": "엑잘티드 오브", "league": "Standard", "checkedAt": 123,
                          "alternatives": [{"currency": "카오스 오브", "amount": 20, "total": 60}]})
        self.assertEqual(economy.quote("엑잘티드 오브", "Standard", 8),
                         {"amount": .25, "total": 2, "currency": "카오스 오브", "league": "Standard", "checkedAt": 123,
                          "alternatives": [{"currency": "신성한 오브", "amount": .0125, "total": .1}]})
        now.assert_called_once()
        self.assertEqual(economy.quote("Chaos Orb", "Standard")["amount"], 4)
        self.assertEqual(economy.quote("완벽한 카오스 오브", "Standard", 5)["total"], 200)
        self.assertEqual(self.conn.request.call_count, 2)

    def test_stack_alternatives_reuse_a_single_overview_and_omit_invalid_rates(self):
        item = {"rarity": "Currency", "label": "완벽한 카오스 오브", "stack": 5, "mods": []}
        quote = trade.price(item, "Standard", [], "kakao", estimate=True)["exchange"]
        self.assertEqual((quote["currency"], quote["total"]), ("엑잘티드 오브", 200))
        self.assertEqual(quote["alternatives"], [
            {"currency": "카오스 오브", "amount": 10, "total": 50},
            {"currency": "신성한 오브", "amount": .5, "total": 2.5}])
        self.assertEqual(self.conn.request.call_count, 2)
        self.clock.return_value += 301
        self.data["core"]["rates"]["exalted"] = float("nan")
        divine = economy.quote("신성한 오브", "Standard", 3)
        self.assertEqual((divine["currency"], divine["total"]), ("카오스 오브", 60))
        self.assertNotIn("alternatives", divine)
        self.assertEqual(self.conn.request.call_count, 3)

    def test_missing_core_labels_use_only_known_rates_without_self_conversion(self):
        self.data["core"].pop("items")
        divine = economy.quote("신성한 오브", "Standard", 3)
        self.assertEqual((divine["currency"], divine["total"]), ("엑잘티드 오브", 240))
        self.assertEqual(divine["alternatives"], [{"currency": "카오스 오브", "amount": 20, "total": 60}])
        self.assertEqual(economy.quote("엑잘티드 오브", "Standard")["amount"], .25)
        self.assertEqual(economy.quote("카오스 오브", "Standard")["amount"], 4)
        with self.assertRaisesRegex(ValueError, "시세가 없습니다"):
            economy.quote("제왕의 오브", "Standard")
        self.assertEqual(self.conn.request.call_count, 2)

    def test_conflicting_core_name_cannot_be_used_as_a_display_unit(self):
        self.data["core"].pop("items")
        self.data["items"].append({"id": "other", "name": "Exalted Orb"})
        with self.assertRaisesRegex(ValueError, "구분"):
            economy.quote("엑잘티드 오브", "Standard")
        quote = economy.quote("완벽한 카오스 오브", "Standard")
        self.assertEqual(quote["currency"], "카오스 오브")
        self.assertEqual([row["currency"] for row in quote["alternatives"]], ["신성한 오브"])
        self.assertEqual(self.conn.request.call_count, 2)

    def test_missing_core_label_does_not_override_a_contradictory_item(self):
        self.data["core"].pop("items")
        self.data["items"].append({"id": "exalted", "name": "Regal Orb"})
        with self.assertRaisesRegex(ValueError, "구분|시세가 없습니다"):
            economy.quote("엑잘티드 오브", "Standard")
        with self.assertRaisesRegex(ValueError, "구분"):
            economy.quote("제왕의 오브", "Standard")
        self.assertEqual(economy.quote("신성한 오브", "Standard")["currency"], "카오스 오브")
        self.assertEqual(self.conn.request.call_count, 2)

    def test_missing_rate_does_not_allow_another_item_to_reuse_a_core_id(self):
        self.data["core"].pop("items")
        del self.data["core"]["rates"]["exalted"]
        self.data["items"].append({"id": "exalted", "name": "Regal Orb"})
        self.data["lines"].append({"id": "exalted", "primaryValue": 1})
        with self.assertRaisesRegex(ValueError, "구분"):
            economy.quote("제왕의 오브", "Standard")
        self.assertEqual(economy.quote("신성한 오브", "Standard")["currency"], "카오스 오브")
        self.assertEqual(self.conn.request.call_count, 2)

    def test_core_name_accepts_only_its_own_id_while_its_rate_is_missing(self):
        names = {"exalted": ("엑잘티드 오브", "Exalted Orb"), "chaos": ("카오스 오브", "Chaos Orb"),
                 "divine": ("신성한 오브", "Divine Orb")}
        rates = {"exalted": 80, "chaos": 20, "divine": 1}
        for key, (korean, english) in names.items():
            primary = "chaos" if key == "divine" else "divine"
            unit = "chaos" if key == "exalted" else "exalted"
            for bad in (None, 0, -1, float("nan"), "80", True):
                def fetch(*labels):
                    economy._prices.cache_clear()
                    core = {k: v for k, v in rates.items() if k not in (key, primary)}
                    if bad is not None:
                        core[key] = bad
                    self.data.update(core={"primary": primary, "rates": core},
                                     items=[*({"id": i, "name": english} for i in labels),
                                            {"id": "perfect", "name": "Perfect Chaos Orb"}],
                                     lines=[{"id": key, "primaryValue": .5}, {"id": "other", "primaryValue": 999},
                                            {"id": "perfect", "primaryValue": 2}])
                    return economy.quote(korean, "Standard", 2)
                with self.subTest(key=key, bad=bad):
                    for labels in (["other"], ["other", key], [key, "other"]):
                        with self.assertRaisesRegex(ValueError, "구분"):
                            fetch(*labels)
                        # Another item in the same response still converts.
                        self.assertEqual(economy.quote("완벽한 카오스 오브", "Standard")["amount"], 2 * rates[unit])
                    self.assertEqual(fetch(key)["total"], rates[unit])
                    with self.assertRaisesRegex(ValueError, "시세가 없습니다"):
                        fetch()  # A price line alone never names an item.

    def test_estimates_multiply_printed_decimals(self):
        def quote(name, stack, value, **rates):
            economy._prices.cache_clear()
            self.data["core"]["rates"] = rates
            self.data["lines"] = [{"id": "perfect", "primaryValue": value}]
            result = economy.quote(name, "Standard", stack)
            return [(row["amount"], row["total"]) for row in (result, *result.get("alternatives", []))]
        perfect = "완벽한 카오스 오브"
        # Both sides of a five-digit tie, and the tie itself.
        for rate, total in ((1.0005, 13.0065), (1.00049, 13.00637), (1.00051, 13.00663)):
            self.assertEqual(quote(perfect, 13, 1, exalted=rate)[0], (rate, total))
        self.assertEqual(quote(perfect, 13, 1, exalted=2, chaos=1.0005),
                         [(2, 26), (1.0005, 13.0065), (1, 13)])
        # Inverse rates divide last, so a repeating unit price cannot spoil the total.
        self.assertEqual(quote("카오스 오브", 30, 1, exalted=1.30055, chaos=3)[0], (float(Fraction("1.30055") / 3), 13.0055))
        self.assertEqual(quote("카오스 오브", 49, 1, exalted=1, chaos=49)[0][1], 1)
        # Independent rational check over ordinary rates and stacks.
        for value, rate, chaos, stack in product((.7, 1.2345, 3e-5), (80.1, .0333), (19.7, 7), (1, 61, 1_000_000)):
            exact = lambda *parts: float(prod(Fraction(str(part)) for part in parts))
            self.assertEqual(quote(perfect, stack, value, exalted=rate, chaos=chaos),
                             [(exact(value, r), exact(value, r, stack)) for r in (rate, chaos, 1)])
            self.assertEqual(quote("카오스 오브", stack, value, exalted=rate, chaos=chaos)[0],
                             tuple(float(Fraction(str(rate)) * n / Fraction(str(chaos))) for n in (1, stack)))

    def test_full_stack_total_equals_holding_that_many(self):
        def quote(stack, full=None):
            result = economy.quote("신성한 오브", "Standard", stack, full)
            return [result, *result.get("alternatives", [])]
        self.data["core"]["primary"] = "divine"
        # Just below, at and above a five-digit tie, in both units.
        for rate in ("1.2344499999999994", "1.23445", "1.2344500000000006"):
            economy._prices.cache_clear()
            self.data["core"]["rates"] = {"exalted": float(rate), "chaos": float(rate) * 2}
            held, expected = quote(1, 10), quote(10)
            self.assertEqual([row["fullTotal"] for row in held], [row["total"] for row in expected])
            self.assertEqual(held[0]["fullTotal"], float(Fraction(rate) * 10))
            self.assertEqual([row["total"] for row in held], [row["total"] for row in quote(1)])
            for row in (*quote(1), *quote(10, 10)):
                self.assertNotIn("fullTotal", row)
        # The capacity comes from the copied item.
        item = items.parse("아이템 희귀도: 화폐\n신성한 오브\n--------\n중첩 개수: 1/10")
        exchange = trade.price(item, "Standard", [], "kakao", estimate=True)["exchange"]
        self.assertEqual(exchange["fullTotal"], float(Fraction(rate) * 10))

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
        self.assertTrue(request.kwargs["headers"]["User-Agent"].startswith("DeckyPOELauncher/0."))
        self.assertNotIn("ExileDeck",request.kwargs["headers"]["User-Agent"])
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

    def test_official_only_items_never_request_an_unrelated_estimate(self):
        self.assertIsNone(economy._resolve("징조 셉터"))
        self.assertIsNone(economy._resolve("징조 문양 방패"))
        for ko,en in (("원기 회복의 징조","Omen of Refreshment"),
                      ("가속의 에센스","Essence of Haste"),("갑각 기폭제","Carapace Catalyst"),
                      ("균열 파편","Breach Splinter"),("혈속박 정수","Bloodbound Essence")):
            self.assertEqual(economy._resolve(ko),("TradeOnly",en))
            self.assertEqual(economy._resolve(ko,korean=True),("TradeOnly",ko))
            with self.assertRaisesRegex(ValueError,"공식 매물"):
                economy.quote(ko,"Standard",3)
        self.assertIsNone(economy._resolve("Private Essence"))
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

    def test_shared_id_cannot_price_two_different_items(self):
        self.data["items"].extend([
            {"id": "iron", "name": "Robust Rune"},
            {"id": "iron", "name": "Greater Iron Rune"},
        ])
        for _ in range(2):
            for label in ("왕성한 룬", "상위 철 룬"):
                with self.assertRaisesRegex(ValueError, "구분"):
                    economy.quote(label, "Standard")
            self.data["items"].reverse()
            self.clock.return_value += 301
        self.assertEqual(self.conn.request.call_count, 3)

    def test_ambiguous_exchange_unit_uses_another_rate_in_the_same_response(self):
        self.data["items"].append({"id": "exalted", "name": "Regal Orb"})
        for label in ("엑잘티드 오브", "제왕의 오브"):
            with self.assertRaisesRegex(ValueError, "구분"):
                economy.quote(label, "Standard")
        divine = economy.quote("신성한 오브", "Standard", 2)
        self.assertEqual((divine["currency"], divine["amount"], divine["total"]), ("카오스 오브", 20, 40))
        self.assertEqual(self.conn.request.call_count, 2)

    def test_conflicting_prices_do_not_depend_on_order(self):
        self.data["lines"].extend([{"id": "iron", "primaryValue": 2},
                                   {"id": "iron", "primaryValue": .025},
                                   {"id": "perfect", "primaryValue": .5}])
        for _ in range(2):
            with self.assertRaisesRegex(ValueError, "서로 다른 단가"):
                economy.quote("상위 철 룬", "Standard")
            self.assertEqual(economy.quote("완벽한 카오스 오브", "Standard")["amount"], 40)
            self.data["lines"].reverse()
            self.clock.return_value += 301

    def test_fresh_estimate_survives_league_expiry_but_does_not_extend_itself(self):
        economy.leagues()
        self.clock.return_value = 999
        price = economy.quote("신성한 오브", "Standard")
        self.clock.return_value = 1001
        economy._retry_at = 1400
        self.assertEqual(economy.quote("신성한 오브", "Standard"), price)
        for name, league in (("상위 철 룬", "Standard"), ("신성한 오브", "Season X")):
            with self.assertRaises(economy.RetryLater):
                economy.quote(name, league)
        self.clock.return_value = 1299
        with self.assertRaises(economy.RetryLater):
            economy.quote("신성한 오브", "Standard")
        self.assertEqual(self.conn.request.call_count, 2)

    def test_price_and_league_expiry_are_relative_to_their_own_fetches(self):
        self.clock.return_value = 899
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)
        self.data["core"]["rates"]["exalted"] = 90
        self.leagues["economyLeagues"] = [{"name": "New Season"}]
        self.clock.return_value = 900
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)
        self.assertEqual(self.conn.request.call_count, 2)
        self.clock.return_value = 1199
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 90)
        self.assertEqual(self.conn.request.call_count, 3)
        self.clock.return_value = 1799
        self.assertEqual(economy.leagues(), ["New Season"])
        self.assertEqual(self.conn.request.call_count, 4)

    @patch.object(economy, "time", return_value=1_800_000_000.9)
    def test_expired_inflight_overview_is_not_cached_as_fresh(self, now):
        economy.leagues()

        def suspended(n):
            self.clock.return_value += 301
            return json.dumps(self.data).encode()

        self.response.read.side_effect = suspended
        with self.assertRaisesRegex(ValueError, "만료"):
            economy.quote("신성한 오브", "Standard")
        self.assertEqual(self.conn.request.call_count, 2)
        self.data["core"]["rates"]["exalted"] = 91
        self.response.read.side_effect = [json.dumps(self.data).encode()]
        quote = economy.quote("신성한 오브", "Standard")
        self.assertEqual(quote["amount"], 91)
        self.assertEqual(quote["checkedAt"], now.return_value)
        self.assertEqual(self.conn.request.call_count, 3)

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

    def test_currency_respects_rate_limit_without_retrying_league(self):
        self.response.status = 429
        self.response.getheader.return_value = "120"
        item = {"rarity": "Currency", "label": "신성한 오브", "stack": 1, "mods": []}
        for now, delay in ((100, 121), (219, 2)):
            self.clock.return_value = now
            with self.assertRaisesRegex(economy.RetryLater, f"한도.*{delay}초") as raised:
                trade.price(item, "Season X", [], "kakao", estimate=True)
            self.assertEqual(raised.exception.retry_after, delay)
            self.assertNotIn("초", raised.exception.message)
        self.conn.request.assert_called_once()
        self.clock.return_value = 222
        self.response.status = 200
        self.assertEqual(trade.price(item, "Season X", [], "kakao", estimate=True)["exchange"]["amount"], 80)

    @patch.object(economy, "time", return_value=1445412480)  # 2015-10-21 07:28 GMT
    def test_http_retry_dates_and_padded_durations(self, now):
        self.response.status = 503
        for retry, date in (
            ("Wed, 21 Oct 2015 07:30:00 GMT", "invalid date"),
            ("Wed Oct 21 07:30:00 2015", "Wed, 21 Oct 2015 07:28:00 GMT"),
            ("00000120", ""),
        ):
            with self.subTest(retry=retry, date=date):
                headers = {"Retry-After": retry, "Date": date}
                self.response.getheader.side_effect = lambda key, default: headers.get(key, default)
                with self.assertRaises(economy.RetryLater) as caught:
                    economy.leagues()
                self.assertEqual(caught.exception.retry_after, 121)
            self.clock.return_value += 121
        self.assertEqual(self.conn.request.call_count, 3)

    def test_estimate_gateway_failures_hold_off_repeated_calls(self):
        self.response.status = 502
        self.response.getheader.return_value = "20"
        with self.assertRaisesRegex(economy.RetryLater, "HTTP 502") as err:
            economy.leagues()
        self.assertEqual(err.exception.retry_after,21)
        with self.assertRaises(economy.RetryLater):
            economy.leagues()
        self.conn.request.assert_called_once()

    def test_embedded_error_cannot_replace_a_valid_overview(self):
        self.response.read.side_effect = [
            json.dumps(self.leagues).encode(),
            json.dumps(dict(self.data, error={"message": "PRIVATE"})).encode(),
            json.dumps(self.data).encode(),
        ]
        with self.assertRaisesRegex(ValueError, "응답") as caught:
            economy.quote("신성한 오브", "Standard")
        self.assertNotIn("PRIVATE", str(caught.exception))
        self.assertEqual(self.conn.request.call_count, 2)
        self.assertEqual(economy.quote("신성한 오브", "Standard")["amount"], 80)
        self.assertEqual(self.conn.request.call_count, 3)

    def test_invalid_overview_sections_do_not_poison_the_next_estimate(self):
        original = self.data
        for key, bad, message in (("core", {}, "환율"), ("items", None, "목록"), ("lines", {}, "목록")):
            with self.subTest(section=key):
                self.data = {**original, key: bad}
                with self.assertRaisesRegex(ValueError, message):
                    economy.quote("상위 철 룬", "Standard")
        self.data = original
        self.data["lines"].append(None)
        self.data["items"].extend([None, {"id": "iron", "name": ""}])
        self.assertEqual(economy.quote("상위 철 룬", "Standard")["amount"], 2)
        self.assertEqual(self.conn.request.call_count, 5)

    def test_network_errors_explain_the_stage_without_private_messages(self):
        for exc, hint in ((economy.socket.gaierror,"DNS"), (TimeoutError,"시간이 초과"), (economy.ssl.SSLError,"보안 연결")):
            self.response.read.side_effect = exc("PRIVATE")
            with self.assertRaisesRegex(ValueError,hint) as err:
                economy.leagues()
            self.assertNotIn("PRIVATE",str(err.exception))
        self.assertEqual(self.conn.close.call_count,3)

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
