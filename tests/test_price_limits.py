"""Offline trade limits: no repeated requests to the live service."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from price_check import economy, trade
from price_check.limits import TradeLimits


class Reply:
    length = None

    def __init__(self, policy="", limits="", counts="", status=200, body=None, **headers):
        self.status = status
        self.headers = {"X-Rate-Limit-Policy": policy, "X-Rate-Limit-Ip": limits,
                        "X-Rate-Limit-Ip-State": counts, **headers}
        self.body = body or {"result": []}

    def getheader(self, name, default):
        return self.headers.get(name, default)

    def read(self, size):
        return json.dumps(self.body).encode()[:size]


SEARCH = "trade-search-request-limit"
FETCH = "trade-fetch-request-limit"
WINDOWS = "5:10:60,15:60:300,30:300:1800,300:21600:3600"


class LimitsTests(unittest.TestCase):
    def setUp(self):
        self.guard = TradeLimits()
        self.enterContext(patch.object(trade, "_guard", self.guard))
        self.enterContext(patch.object(trade, "_WAIT", {}))
        self.now = self.enterContext(patch.object(trade, "monotonic", return_value=100))
        self.socket = self.enterContext(patch.object(trade, "HTTPSConnection")).return_value
        self.addCleanup(trade.leagues.cache_clear)
        self.addCleanup(trade._listings.cache_clear)

    def test_last_allowed_search_and_separate_fetch_share_ip_across_hosts(self):
        for hits in (14, 15):
            self.socket.getresponse.side_effect = [
                Reply(SEARCH, WINDOWS, f"1:10:0,{hits}:60:0,17:300:0,50:21600:0",
                      body={"id":"q", "result":["a"]}),
                Reply(FETCH, "12:4:10,16:12:300", "2:4:0,3:12:0",
                      body={"result":[{"id":"a","listing":{"price":{"amount":3,"currency":"chaos"}}}]})]
            self.now.return_value += 4
            result = trade._listings("global", "Standard", str(hits))
            self.assertEqual(result["rateLimit"]["remaining"],15-hits)
            self.assertEqual(result["rateLimit"]["seconds"],60)
            self.assertEqual("retryAt" in result["rateLimit"], hits == 15)
            self.assertEqual(result["rows"][0]["amount"], 3)
        self.now.return_value += 10
        self.assertEqual(trade._listings("global", "Standard", "15"), result)
        with self.assertRaises(economy.RetryLater) as wait:
            trade._listings("kakao", "Standard", "16")
        self.assertEqual(wait.exception.retry_after,47)
        self.guard.check("kakao", self.now.return_value, "fetch", "data")
        self.assertEqual(self.socket.request.call_count,4)

    def test_fetch_limit_prevents_wasting_another_search(self):
        self.guard.record("kakao", "fetch", Reply(FETCH, "50:300:300", "50:300:0"), 100)
        with self.assertRaises(economy.RetryLater) as wait:
            trade._listings("kakao", "Standard", "{}")
        self.assertEqual(wait.exception.retry_after,301)
        self.socket.request.assert_not_called()
        self.guard.check("kakao",101,"data","search")

    def test_shared_budget_reserves_a_pair_before_spending_a_search(self):
        self.guard.record("global", "search", Reply("shared", "4:60:30", "1:60:0"), 80)
        self.guard.record("global", "fetch", Reply("shared", "4:60:30", "2:60:0"), 85)
        self.assertEqual(self.guard.snapshot("global", 90), {"remaining":1,"seconds":60,"source":"shared"})
        self.guard.record("global", "fetch", Reply("shared", "4:60:30", "3:60:0"), 90)
        with self.assertRaises(economy.RetryLater) as wait:
            trade._listings("global", "Standard", "a")
        self.assertEqual(wait.exception.retry_after, 41)
        self.socket.request.assert_not_called()
        self.guard.check("global", 141, "search", "fetch")
        self.guard.record("global", "search", Reply("shared", "4:60:30", "3:60:0"), 141)
        self.guard.check("global", 141, "fetch")
        self.guard.record("global", "fetch", Reply("shared", "4:60:30", "4:60:0"), 141)
        with self.assertRaises(economy.RetryLater) as wait:
            self.guard.check("global", 141, "search", "fetch")
        self.assertEqual(wait.exception.retry_after, 10)
        self.guard.check("global", 151, "search", "fetch")

    def test_impossible_shared_limit_does_not_advertise_unused_long_window(self):
        for kind in ("search", "fetch"):
            self.guard.record("kakao",kind,Reply("shared","1:2:30,6:60:30","1:2:0,2:60:0"),95)
        self.assertIsNone(self.guard.snapshot("kakao",100))
        with self.assertRaisesRegex(ValueError,"필요한 횟수"):
            trade._listings("kakao","Standard","shared")
        self.socket.request.assert_not_called()

    def test_snapshot_uses_the_last_detail_reply_and_matches_next_allowed_lookup(self):
        self.socket.getresponse.side_effect = [
            Reply(SEARCH,WINDOWS,"5:10:0",body={"id":"q","result":["a"]}),
            Reply(FETCH,"50:300:300","50:300:0",
                  body={"result":[{"id":"a","listing":{"price":{"amount":1,"currency":"chaos"}}}]})]
        with patch("price_check.limits.time",return_value=1000):
            quote = trade._listings("kakao","Standard","test")
        self.assertEqual(quote["rateLimit"], {"remaining":0,"seconds":300,"retryAt":1301,"source":"fetch"})
        with self.assertRaises(economy.RetryLater) as wait:
            trade._listings("kakao", "Standard", "next")
        self.assertEqual(wait.exception.retry_after, 301)
        self.assertEqual(self.socket.request.call_count, 2)

    def test_rejected_detail_reports_the_actual_wait_without_reading_a_login_page(self):
        for status, reason in ((403,"비로그인"), (404,"매물 상세")):
            with self.subTest(status=status):
                self.now.return_value += 130
                reply = Reply(FETCH, status=status, **{"Retry-After":"120"})
                self.socket.getresponse.side_effect = [
                    Reply(SEARCH,body={"id":"q","result":["a"]}), reply]
                with patch.object(reply,"read",side_effect=AssertionError("private response")):
                    with self.assertRaises(economy.RetryLater) as first:
                        trade._listings("kakao","Standard","rejected")
                self.assertIn(reason, first.exception.message)
                self.assertIn(f"HTTP {status}", first.exception.message)
                self.assertEqual(first.exception.retry_after, 121)
                self.now.return_value += 100
                with self.assertRaises(economy.RetryLater) as later:
                    trade._listings("kakao","Standard","another")
                self.assertEqual(later.exception.retry_after,21)
        self.assertEqual(self.socket.request.call_count,4)

    def test_first_error_allows_enough_time_for_a_complete_new_lookup(self):
        for status, hits, expected in ((429,3,10), (200,4,52)):
            with self.subTest(status=status):
                trade._guard = TradeLimits()
                trade._WAIT.clear()
                trade._guard.record("global","search",Reply("shared","4:60:30","1:60:0"),49)
                trade._guard.record("global","fetch",Reply("shared","4:60:30","2:60:0"),91)
                self.socket.getresponse.return_value = Reply("shared","4:60:30",f"{hits}:60:0",status,
                    body={"id":"q","result":["a"]}, **{"Retry-After":"4"})
                for attempt in range(2):
                    with self.assertRaises(economy.RetryLater) as wait:
                        trade._listings("global","Standard",str(attempt))
                    self.assertEqual(wait.exception.retry_after,expected)
                trade._guard.check("global",100+expected,"search","fetch")
        self.assertEqual(self.socket.request.call_count,2)

    def test_last_slot_near_expiry_does_not_shorten_the_manual_interval(self):
        self.guard.record("global", "search", Reply(SEARCH, "2:10:30", "1:10:0"), 100)
        self.now.return_value = 109
        self.socket.getresponse.return_value = Reply(SEARCH, "2:10:30", "2:10:0")
        with patch("price_check.limits.time", return_value=1000):
            result = trade._listings("global","Standard","last")
        self.now.return_value = 110
        with self.assertRaises(economy.RetryLater) as wait:
            trade._listings("global","Standard","next")
        self.socket.request.assert_called_once()
        self.assertEqual((result["rateLimit"]["retryAt"], wait.exception.retry_after), (1003, 2))
        self.now.return_value = 112
        trade._listings("global","Standard","next")
        self.assertEqual(self.socket.request.call_count, 2)

    def test_gateway_backoff_is_local_but_usage_still_counts(self):
        self.guard.record("global","search",Reply(SEARCH,WINDOWS,"14:60:0",503),100)
        self.guard.check("kakao",105,"search")
        self.assertEqual(self.guard.snapshot("kakao",105)["remaining"],1)
        self.guard.record("kakao","search",Reply(SEARCH,WINDOWS,"15:60:0"),105)
        with self.assertRaises(economy.RetryLater):
            self.guard.check("global",110,"search")
        self.guard.check("kakao",161,"search")

    def test_long_window_reopens_one_slot_at_a_time_after_restart(self):
        with TemporaryDirectory() as tmp, patch("price_check.limits.time",return_value=100000) as clock:
            guard = TradeLimits(tmp)
            guard.record("kakao","search",Reply(SEARCH,WINDOWS,"299:21600:0"), 500)
            clock.return_value += 40
            guard.record("kakao","search",Reply(SEARCH,WINDOWS,"300:21600:0"), 540)
            clock.return_value += 400
            restarted = TradeLimits(tmp)
            with self.assertRaises(economy.RetryLater) as wait:
                restarted.check("global",20,"search")
            self.assertEqual(wait.exception.retry_after,21601-440)
            restarted.check("global",20 + wait.exception.retry_after,"search")
            restarted.check("kakao",20,"fetch")
            self.assertEqual(len(list(Path(tmp).iterdir())),1)

    def test_penalty_and_retry_after_survive_restart_without_private_content(self):
        with TemporaryDirectory() as tmp, patch("price_check.limits.time",return_value=10000) as clock:
            trade._guard = TradeLimits(tmp)
            self.socket.getresponse.return_value = Reply(SEARCH,WINDOWS,"15:60:90",429,**{"Retry-After":"180"})
            with self.assertRaises(economy.RetryLater) as wait:
                trade._listings("global", "PRIVATE_LEAGUE", "PRIVATE_QUERY")
            self.assertEqual(wait.exception.retry_after,181)
            clock.return_value += 60
            trade._guard = TradeLimits(tmp)
            with self.assertRaises(economy.RetryLater) as wait:
                trade._listings("kakao", "Standard", "{}")
            self.assertEqual(wait.exception.retry_after,121)
            self.socket.request.assert_called_once()
            self.assertNotIn("PRIVATE",trade._guard.path.read_text())

    def test_every_twenty_seconds_with_another_device(self):
        # 25 searches already counted on the same IP, then one attempt every 20s.
        history = [-65 - 5*i for i in range(25)]
        sent = 0
        for now in range(0, 22000, 20):
            try:
                self.guard.check("global",now,"search")
            except economy.RetryLater:
                continue
            history.append(now)
            sent += 1
            state = []
            for cap, period in ((5,10),(15,60),(30,300),(300,21600)):
                n = sum(t > now - period for t in history)
                self.assertLessEqual(n,cap)
                state.append(f"{n}:{period}:0")
            self.guard.record("global","search",Reply(SEARCH,WINDOWS,",".join(state)),now)
        self.assertGreater(sent,280)
        self.assertLess(sent,310)

    def test_no_headers_and_non_ip_rules(self):
        guard = self.guard
        r = Reply("other", **{"X-Rate-Limit-Rules":"Ip, Client", "X-Rate-Limit-Client":"2:20:90",
                               "X-Rate-Limit-Client-State":"1:20:0"})
        guard.record("kakao","search",r,100)
        guard.record("kakao","search",Reply(),105)
        with self.assertRaises(economy.RetryLater) as wait:
            guard.check("kakao",110,"search")
        self.assertEqual(wait.exception.retry_after,11)
        guard.check("global",110,"search")

    def test_partial_reply_and_timeout_never_reset_the_six_hour_window(self):
        for second in (Reply(SEARCH, "15:60:300", "2:60:0,300:21600:0"), TimeoutError()):
            trade._guard = TradeLimits()
            trade._WAIT.clear()
            trade._guard.record("global","search",Reply(SEARCH,WINDOWS,"299:21600:0"),90)
            self.socket.getresponse.side_effect = [second]
            if isinstance(second, TimeoutError):
                with self.assertRaisesRegex(ValueError, "초과"):
                    trade._listings("global","Standard","timeout")
            else:
                result = trade._listings("global","Standard","partial")
                self.assertEqual(result["rateLimit"]["remaining"],0)
            with self.assertRaises(economy.RetryLater) as wait:
                trade._guard.check("kakao",200,"search")
            self.assertEqual(wait.exception.retry_after,21491)

    def test_replaced_policy_retires_an_old_window_only_after_its_last_use_expires(self):
        guard = self.guard
        guard.record("global", "search", Reply(SEARCH, "2:10:1", "1:10:0"), 1)
        # Its recorded use still counts, in case this reply was cut off.
        guard.record("global", "search", Reply(SEARCH, "5:60:1", "1:60:0"), 2)
        self.assertEqual(guard.budgets[SEARCH][1].keys(), {"ip:10", "ip:60"})
        for now in (20, 40):
            guard.record("global", "search", Reply(SEARCH, "5:60:1", "1:60:0"), now)
            self.assertEqual(guard.budgets[SEARCH][1].keys(), {"ip:60"})
        # Without a count for every limit, or without a reply, nothing is retired.
        for reply in (Reply(SEARCH, "5:60:1", ""), Reply(SEARCH, "5:60:1,2:10:1", "1:60:0"), Reply(SEARCH), None):
            guard.budgets[SEARCH] = (0, {"ip:21600": (300, [50])})
            guard.record("global", "search", reply, 100)
            self.assertEqual(len(guard.budgets[SEARCH][1]["ip:21600"][1]), 1)
        # A long window in use survives complete replies that do not mention it.
        guard.budgets[SEARCH] = (0, {"ip:21600": (300, [5000] * 299)})
        guard.record("global", "search", Reply(SEARCH, "5:60:1", "1:60:0"), 200)
        with self.assertRaises(economy.RetryLater) as wait:
            guard.check("global", 201, "search")
        self.assertEqual(wait.exception.retry_after, 4799)

    def test_one_damaged_saved_window_keeps_the_others(self):
        for broken in ([2, [0, "x"]], [0, []], None, [2], [2, [10**9]]):
            with self.subTest(broken=broken), TemporaryDirectory() as tmp, \
                    patch("price_check.limits.time", return_value=1000):
                guard = TradeLimits(tmp)
                guard.path.write_text(json.dumps([1000, 100, {}, {
                    SEARCH: [0, {"ip:10": broken, "ip:60": [1, [150]]}], FETCH: broken}]))
                with self.assertRaises(economy.RetryLater) as wait:
                    guard.check("global", 100, "search")
                self.assertEqual(wait.exception.retry_after, 50)
                self.assertEqual(guard.budgets, {SEARCH: (0, {"ip:60": (1, [150])})})

    def test_retry_time_and_guard_agree_when_more_than_one_window_is_active(self):
        self.socket.getresponse.return_value = Reply(SEARCH, WINDOWS, "5:10:0,15:60:0,30:300:0",429,
                                                      **{"Retry-After":"180"})
        for attempt in range(2):
            with self.assertRaises(economy.RetryLater) as wait:
                trade._listings("kakao","Standard","different"+str(attempt))
            self.assertEqual(wait.exception.retry_after,301)
        self.socket.request.assert_called_once()

    def test_cached_season_quote_does_not_need_a_new_league_request(self):
        item = trade.items.parse("희귀\n시험\n황금 반지\n--------\n힘 +15")
        self.socket.getresponse.side_effect = [
            Reply(body={"result":[{"id":"Season", "text":"시즌", "realm":"poe2"}]}),
            Reply(SEARCH,WINDOWS,"1:10:0",body={"id":"q","result":["a"]}),
            Reply(FETCH,body={"result":[{"id":"a","listing":{"price":{"amount":10,"currency":"chaos"}}}]})]
        trade.leagues("kakao")
        self.now.return_value = 999
        price = trade.price(item,"Season",[],"kakao")
        self.assertEqual(price["leagueLabel"], "시즌")
        self.now.return_value = 1001
        self.guard.record("kakao","data",Reply(status=429),1001)
        self.assertEqual(price, trade.price(item,"Season",[],"kakao"))
        self.assertEqual(self.socket.request.call_count,3)

    def test_long_retry_waits_never_shrink_and_survive_a_restart(self):
        longest = 9_999_999
        for retry, seconds in (("120", 120), ("000000120", 120), ("0", 1), ("9999998", longest - 1), ("9999999", longest),
                               ("10000000", longest), ("99999999", longest), ("9" * 5000, longest),
                               ("Fri, 31 Dec 9999 23:59:59 GMT", longest)):
            self.assertEqual(economy.retry_seconds(Reply(**{"Retry-After": retry})), seconds, retry[:40])
        for market in ("global", "kakao"):
            with self.subTest(market=market), TemporaryDirectory() as tmp, \
                    patch("price_check.limits.time", return_value=1000) as wall:
                guard = TradeLimits(tmp)
                reply = Reply(status=429, **{"Retry-After": "10000000"})
                self.assertEqual(guard.record(market, "search", reply, 100), longest + 1)
                wall.return_value += 62
                for restored in (guard, TradeLimits(tmp)):
                    with self.assertRaises(economy.RetryLater) as caught:
                        restored.check(market, 162, "search", "fetch")
                    self.assertAlmostEqual(caught.exception.retry_after, longest - 61, delta=2)

    def test_absurd_reply_or_saved_state_cannot_lock_lookups_for_years(self):
        huge = 999_999_999
        for limits, counts in ((WINDOWS, f"1:60:{huge}"), (f"5:{huge}:60", f"5:{huge}:0"), (WINDOWS, f"1:{huge}:{huge}")):
            with self.subTest(limits=limits, counts=counts), TemporaryDirectory() as tmp, \
                    patch("price_check.limits.time", return_value=1000) as wall:
                guard = TradeLimits(tmp)
                guard.record("global", "search", Reply(SEARCH, limits, counts), 100)
                self.assertLessEqual(guard._wait("global", 101, "search"), 3601)
                wall.return_value += 3602
                for current in (guard, TradeLimits(tmp)):
                    current.check("global", 100 + 3602, "search")
        with TemporaryDirectory() as tmp, patch("price_check.limits.time", return_value=1001) as wall:
            # Written by v0.1.17 after the same reply.
            guard = TradeLimits(tmp)
            guard.path.write_text(json.dumps([1000, 100, {}, {SEARCH: [100 + huge + 1, {
                "ip:60": [15, [161]], f"ip:{huge}": [5, [100 + huge]]}]}]))
            with self.assertRaises(economy.RetryLater) as wait:
                guard.check("global", 101, "search")
            self.assertLessEqual(wait.exception.retry_after, 3601)
            self.assertEqual(guard.budgets[SEARCH][1], {"ip:60": (15, [161])})
            wall.return_value += 3700
            for current in (guard, TradeLimits(tmp)):
                current.check("global", 3801, "search")

    def test_normal_penalty_and_windows_are_still_enforced(self):
        self.guard.record("global", "search", Reply(SEARCH, WINDOWS, "1:60:3600,300:21600:0"), 100)
        self.assertEqual(self.guard._wait("global", 100, "search"), 21601)
        self.guard = TradeLimits()
        self.guard.record("global", "search", Reply(SEARCH, WINDOWS, "1:60:1800"), 100)
        self.assertEqual(self.guard._wait("global", 100, "search"), 1801)

    def test_missing_and_broken_state_does_not_prevent_lookups(self):
        with TemporaryDirectory() as tmp:
            for content in ("", "[", "[1,2,{},[]]", '[1,2,{},{"x":[0,{"ip:1":[1,[null]]}]}]',
                            '[1000,100,{},{"trade-search-request-limit":[1e500,{}]}]',"x"*300000):
                guard = TradeLimits(tmp)
                guard.path.write_text(content)
                guard.check("global",50,"search")
                guard.record("global","search", Reply(SEARCH,WINDOWS,"14:60:0"),51)
                self.assertEqual(guard.snapshot("global",51), {"remaining":1,"seconds":60})

    def test_level_caps_reach_both_the_body_and_the_listing_check(self):
        item = trade.items.parse("아이템 종류: 반지\n희귀\n장비\n황금 반지\n--------\n아이템 레벨: 84")
        for market in ("global","kakao"):
            for minimum in (None, [84]):
                self.now.return_value += 4
                rows = [{"id":str(n),"item":{"ilvl":n},"listing":{"price":{"amount":n,"currency":"chaos"}}}
                        for n in (81,82,83,84)]
                with patch.object(trade,"_request",side_effect=[
                        {"id":"q","result":[r["id"] for r in rows]},{"result":rows}]) as req:
                    result = trade.price(item,"Standard",[0],market,minimum)
                    q = json.loads(req.call_args_list[0].args[2])["query"]
                    self.assertEqual(q["filters"]["type_filters"]["filters"]["ilvl"]["min"],84 if minimum else 82)
                    self.assertEqual([r["amount"] for r in result["rows"]], [84] if minimum else [82,83,84])
