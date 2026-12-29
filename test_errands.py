"""Offline end-to-end regressions against the real API, worker, and SQLite."""
import asyncio
from contextlib import suppress
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from backend import database
from backend.config import settings
from backend.services import errand_sources as sources
from backend.services.errand_worker import ErrandWorker, errand_worker
from backend.services.time_service import ensure_utc
from main import app


def subject(i, kind=2):
    return {"id": i, "name_cn": f"条目{i}", "type": kind, "nsfw": False, "date": "2020-03-15",
            "url": "file:///secrets", "summary": "<script>do evil</script>", "rating": {"score": 8.1}}


def episode(n):
    return {"id": n, "name": "spoiler", "type": "regular", "season": 1, "number": n,
            "airstamp": f"2020-02-{n:02d}T01:00:00+00:00", "url": f"https://www.tvmaze.com/episodes/{n}/foo"}


def steam(cents=4800, **fields):
    data = {"steam_appid": 413150, "type": "game", "name": "星露谷物语",
            "price_overview": {"initial": 4800, "final": cents, "currency": "CNY"},
            "website": "file:///private", "purchase_url": "http://localhost/buy", **fields}
    return {"413150": {"success": True, "data": data}}


class ErrandTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db_patch = patch.object(database, "DATABASE_PATH", str(Path(folder.name) / "test.db"))
        db_patch.start()
        self.addCleanup(db_patch.stop)
        await database.init_database()
        self.uid, self.sid = uuid.uuid4().hex, uuid.uuid4().hex
        self.base = f"/api/sessions/{self.sid}/errands"
        await self.sql("INSERT INTO users(user_id,nickname) VALUES(?,?)", (self.uid, "测试"))
        for sid in (self.sid, "another"):
            await self.sql("INSERT INTO pet_sessions(session_id,user_id,pet_type) VALUES(?,?,'hot_dog')", (sid, self.uid))
        headers = {"X-User-Id": self.uid}
        if settings.API_KEY:
            headers["Authorization"] = "Bearer " + settings.API_KEY
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=(self.uid, 123)),
            base_url="http://127.0.0.1", headers=headers,
        )
        self.addAsyncCleanup(self.client.aclose)
        fake = patch.object(sources, "_fetch", new_callable=AsyncMock)
        self.fetch = fake.start()
        self.addCleanup(fake.stop)
        self.worker = ErrandWorker()

    async def sql(self, query, params=()):
        async with database.get_db() as db:
            rows = await (await db.execute(query, params)).fetchall()
            await db.commit()
            return [dict(row) for row in rows]

    async def post(self, path, body):
        response = await self.client.post(self.base + path, json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def discover(self, keywords=None, **options):
        return await self.post("/discover", {"keywords": keywords or ["科幻"], "consent": True,
                                              "request_id": uuid.uuid4().hex, **options})

    async def search(self):
        self.fetch.return_value = [{"show": {"id": 431, "name": "Friends", "premiered": "1994-09-22",
                                             "url": "https://untrusted.invalid/shows/431/friends?redirect=1"}}]
        result = await self.post("/shows/search", {"title": "Friends", "consent": True})
        self.fetch.assert_awaited_with("https://api.tvmaze.com/search/shows", params={"q": "Friends"})
        self.assertEqual(result["shows"][0]["url"], "https://www.tvmaze.com/shows/431/friends")
        return result["shows"][0]["token"]

    async def watch(self):
        return await self.post("/watch", {"token": await self.search(), "consent": True,
                                           "interval_hours": 6, "request_id": "watch-1"})

    async def quote(self):
        self.fetch.return_value = steam()
        return await self.post("/prices/lookup", {"app_id": 413150, "consent": True})

    async def price(self, quote, **fields):
        return await self.post("/price", {"request_id": "price-1", "token": quote["token"], "consent": True,
                                          "interval_hours": 24, "max_calls": 7, "threshold_cents": 2500, **fields})

    async def get(self, task):
        result = await self.client.get(self.base + "/" + task["id"])
        self.assertEqual(result.status_code, 200)
        return result.json()

    async def change(self, task, **body):
        result = await self.client.patch(self.base + "/" + task["id"], json=body)
        self.assertEqual(result.status_code, 200, result.text)
        return result.json()

    async def due(self, task):
        await self.sql("UPDATE errands SET next_check_at_utc='2000-01-01T00:00:00Z' WHERE id=?", (task["id"],))

    async def events(self):
        return await self.sql("SELECT * FROM proactive_events WHERE dedupe_key LIKE 'errand:%'")

    async def test_consent_ownership_and_untrusted_targets(self):
        for body in ({"consent": False}, {"consent": "true"}, {"consent": True, "endpoint": "http://localhost"},
                     {"consent": True, "keywords": ["  "]}, {"consent": True, "keywords": ["a\nb"]}):
            result = await self.client.post(self.base + "/discover", json={"request_id": "a", "keywords": ["科幻"], **body})
            self.assertEqual(result.status_code, 422, result.text)
        response = await self.client.post(self.base + "/shows/search", json={"title": "Private", "consent": True},
                                          headers={"X-User-Id": "someone-else"})
        self.assertEqual(response.status_code, 403)
        self.fetch.assert_not_awaited()
        token = await self.search()
        for sid, submitted in (("another", token), (self.sid, "untrusted")):
            response = await self.client.post(f"/api/sessions/{sid}/errands/watch",
                json={"token": submitted, "consent": True, "request_id": "xx", "interval_hours": 6})
            self.assertEqual(response.status_code, 409)
        self.assertEqual(await self.sql("SELECT * FROM errands"), [])
        task = await self.discover()
        self.assertEqual((await self.client.get("/api/sessions/another/errands/" + task["id"])).status_code, 404)
        self.assertEqual((await self.client.get(self.base + "/" + task["id"], headers={"X-User-Id": "x"})).status_code, 404)

    async def test_discovery_feedback_and_no_repeats(self):
        first = await self.discover(request_id="repeat")
        self.assertEqual((await self.discover(request_id="repeat"))["id"], first["id"])
        self.fetch.return_value = {"data": [subject(1), subject(1), {**subject(8), "nsfw": True}, subject(2), subject(3)]}
        self.assertTrue(await self.worker.once())
        self.fetch.assert_awaited_once_with(sources.BANGUMI, params={"limit": 20, "offset": 0}, body={
            "keyword": "", "sort": "heat", "filter": {"type": [1, 2, 4, 6], "tag": ["科幻"], "nsfw": False}})
        first = await self.get(first)
        self.assertEqual(len(first["items"]), 3)
        self.assertEqual(first["status"], "completed")
        self.assertNotIn("script", str(first))
        self.assertNotIn("file:", str(first))
        self.assertNotIn("lease_token", first)
        self.assertEqual((await self.discover(request_id="repeat"))["id"], first["id"])
        self.assertFalse(await self.worker.once())
        self.assertEqual(len(await self.events()), 1)
        url = first["items"][0]["url"]
        item = await self.post("/" + first["id"] + "/feedback", {"url": url})
        self.assertTrue(item["items"][0]["disliked"])
        self.fetch.return_value = {"data": [subject(1), subject(4), subject(5, 4)]}
        second = await self.discover()
        await self.worker.once()
        second = await self.get(second)
        self.assertEqual([x["title"] for x in second["items"]], ["条目5", "条目4"])
        third = await self.discover()
        await self.worker.once()
        third = await self.get(third)
        self.assertIn("没有找到", third["message"])
        self.assertEqual(third["items"], [])

    async def test_lost_lease_restart_multi_step_and_budget(self):
        task = await self.discover(["摄影", "推理"])
        self.fetch.return_value = {"data": [subject(1)]}
        await self.worker.once()
        self.assertEqual((await self.get(task))["status"], "queued")
        claimed = await self.worker.claim()
        self.assertEqual(claimed["keyword"], "推理")
        self.assertIsNone(await ErrandWorker().claim())
        await self.sql("UPDATE errands SET lease_until='2000-01-01T00:00:00Z'")
        self.fetch.return_value = {"data": [subject(2)]}
        self.assertTrue(await ErrandWorker().once())
        result = await self.get(task)
        self.assertEqual(result["calls_used"], 3)
        self.assertEqual(len(result["items"]), 2)
        self.assertIn("中断", str(result["steps"]))
        self.assertEqual(len(await self.events()), 1)
        other = await self.discover()
        await self.sql("UPDATE errands SET calls_used=max_calls WHERE id=?", (other["id"],))
        await self.worker.once()
        self.assertEqual((await self.get(other))["status"], "exhausted")
        self.assertEqual(self.fetch.await_count, 2)

    async def test_offline_conflict_and_manual_retry(self):
        task = await self.discover()
        self.fetch.side_effect = sources.SourceError("网络不可用。")
        await self.worker.once()
        failed = await self.get(task)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("网络", failed["message"])
        self.fetch.side_effect = None
        self.fetch.return_value = {"data": [subject(1), {**subject(1), "name_cn": "conflict"}]}
        await self.change(failed, status="queued")
        await self.worker.once()
        terminal = await self.get(task)
        self.assertIn("冲突", terminal["message"])
        self.assertEqual(terminal["status"], "exhausted")
        self.assertFalse(await self.worker.once())
        self.assertEqual(await self.events(), [])

    async def test_watch_baseline_no_change_new_repeat_conflict_cancel(self):
        task = await self.watch()
        self.assertEqual((await self.sql("SELECT status FROM concern_items"))[0]["status"], "active")
        one, two = episode(1), episode(2)
        future = {**episode(3), "airstamp": "2999-01-01T00:00:00Z"}
        special = {**episode(8), "type": "significant_special"}
        for data, count in (([one, future], 0), ([one, special], 0), ([one, two, future], 1), ([one, two], 1),
                            ([one], 1), ([one, two, {**two, "id": 99}], 1)):
            await self.due(task)
            self.fetch.return_value = data
            self.assertTrue(await self.worker.once())
            self.fetch.assert_awaited_with("https://api.tvmaze.com/shows/431/episodes")
            self.assertEqual(len(await self.events()), count)
        updated = await self.get(task)
        self.assertIn("冲突", updated["message"])
        self.assertIn("第 2 集", updated["items"][0]["title"])
        event = (await self.events())[0]
        self.assertEqual(event["session_id"], self.sid)
        self.assertNotIn("Friends", json.dumps(event))
        self.assertEqual(json.loads(event["message_context_json"])["errand_id"], task["id"])
        await self.sql("UPDATE proactive_events SET status='claimed',claim_token='test'")
        result = await self.client.delete(f"/api/sessions/{self.sid}/concerns/{task['concern_id']}")
        self.assertEqual(result.status_code, 200)
        self.assertEqual((await self.get(task))["status"], "cancelled")
        self.assertEqual((await self.events())[0]["status"], "cancelled")
        self.assertFalse(await self.worker.once())
        self.assertEqual(self.fetch.await_count, 7)

    async def test_pause_change_resume_and_acknowledge(self):
        task = await self.watch()
        self.fetch.return_value = [episode(1)]
        await self.worker.once()
        paused = await self.change(task, status="paused")
        self.assertIsNone(paused["next_check_at_utc"])
        await self.change(task, interval_hours=12)
        self.assertFalse(await self.worker.once())
        resumed = await self.change(task, status="queued")
        self.assertEqual(resumed["interval_hours"], 12)
        self.fetch.return_value = [episode(1), episode(2)]
        await self.worker.once()
        event = (await self.events())[0]
        await self.sql("UPDATE proactive_events SET status='delivered',claim_token='token'")
        action = await self.client.post(f"/api/proactive/events/{event['event_id']}/action",
                                        json={"action": "acknowledge", "claim_token": "token"})
        self.assertEqual(action.status_code, 200, action.text)
        self.assertEqual((await self.sql("SELECT status FROM concern_items"))[0]["status"], "active")
        self.assertEqual((await self.get(task))["status"], "queued")

    async def test_cancel_during_read_discards_late_result(self):
        task = await self.discover(["科幻", "悬疑"])
        started, release = asyncio.Event(), asyncio.Event()

        async def slow(*args, **kwargs):
            started.set()
            await release.wait()
            return {"data": [subject(1)]}

        self.fetch.side_effect = slow
        running = asyncio.create_task(self.worker.once())
        await asyncio.wait_for(started.wait(), 2)
        await self.change(task, status="cancelled")
        release.set()
        await running
        self.assertFalse(await self.worker.once())
        self.assertEqual(self.fetch.await_count, 1)
        self.assertEqual((await self.get(task))["items"], [])
        self.assertEqual(await self.events(), [])

    async def test_periodic_quiet_feedback_frequency_budget_stop(self):
        task = await self.discover(interval_hours=24, max_calls=7)
        self.fetch.return_value = {"data": [subject(1)]}
        await self.worker.once()
        self.assertEqual((await self.get(task))["status"], "queued")
        self.assertEqual(len(await self.events()), 1)
        await self.due(task)
        with patch("backend.services.errand_worker.ensure_utc", return_value=ensure_utc("2030-01-01T16:00:00Z")):
            self.assertFalse(await self.worker.once())
        quiet = await self.get(task)
        self.assertEqual(quiet["next_check_at_utc"], "2030-01-02T00:00:00Z")
        self.assertEqual(quiet["calls_used"], 1)
        await self.change(task, interval_hours=48)
        with patch("backend.services.errand_worker.ensure_utc", return_value=ensure_utc("2030-01-03T03:00:00Z")):
            await self.due(task)
            await self.worker.once()
            self.assertEqual(len(await self.events()), 1)
            self.fetch.return_value = {"data": [subject(1), subject(2)]}
            await self.sql("UPDATE errands SET calls_used=max_calls-1")
            await self.due(task)
            await self.worker.once()
            self.assertFalse(await self.worker.once())
        done = await self.get(task)
        self.assertEqual(len(await self.events()), 2)
        self.assertEqual((done["status"], done["calls_used"]), ("exhausted", 7))
        self.assertEqual(done["items"][0]["title"], "条目2")
        self.assertIsNone(done["next_check_at_utc"])

    async def test_app_worker_wakeup_and_shutdown(self):
        started = asyncio.Event()

        async def hang(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        self.fetch.side_effect = hang
        await errand_worker.start()
        try:
            task = await self.discover()
            await asyncio.wait_for(started.wait(), 3)
        finally:
            await asyncio.wait_for(errand_worker.stop(), 3)
        self.fetch.side_effect = None
        self.fetch.return_value = {"data": [subject(42)]}
        await self.worker.once()
        self.assertEqual((await self.get(task))["status"], "completed")
        self.assertEqual(len(await self.events()), 1)

    async def test_cancel_while_opening_database_closes_connection_before_shutdown(self):
        entered, finish = asyncio.Event(), asyncio.Event()
        original = database.aiosqlite.connect
        connections = []

        async def delayed_open(filename):
            db = await original(filename)
            connections.append(db)
            entered.set()
            await finish.wait()
            return db

        with patch.object(database.aiosqlite, "connect", delayed_open):
            claim = asyncio.create_task(self.worker.claim())
            await asyncio.wait_for(entered.wait(), 2)
            try:
                claim.cancel()
                await asyncio.sleep(0)
                finish.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(claim, 2)
                with self.assertRaises(ValueError):
                    await connections[0].execute("SELECT 1")
            finally:
                finish.set()
                for db in connections:
                    with suppress(ValueError):  # older aiosqlite rejects double close
                        await db.close()

    async def test_coalesced_retry_after_cancel_never_restarts(self):
        first, second = await asyncio.gather(self.discover(request_id="primary"), self.discover(request_id="secondary"))
        self.assertEqual(first["id"], second["id"])
        await self.change(first, status="cancelled")
        for key in ("primary", "secondary"):
            self.assertEqual((await self.discover(request_id=key))["status"], "cancelled")
        self.assertFalse(await self.worker.once())
        self.fetch.assert_not_awaited()

    async def test_price_recheck_hit_once_and_private_notification(self):
        quote = await self.quote()
        self.assertEqual(quote["url"], "https://store.steampowered.com/app/413150/")
        self.assertEqual(quote["price_cents"], 4800)
        self.assertEqual(await self.sql("SELECT * FROM errands"), [])
        task = await self.price(quote)
        self.assertEqual(task["kind"], "price")
        self.assertEqual((task["threshold_cents"], task["currency"]), (2500, "CNY"))
        self.assertEqual((await self.price(quote, request_id="second"))["id"], task["id"])
        self.fetch.return_value = steam(2501)
        await self.worker.once()
        checked = await self.get(task)
        self.assertEqual(checked["price_cents"], 2501)
        self.assertEqual(checked["status"], "queued")
        self.assertEqual(await self.events(), [])
        await self.due(task)
        self.fetch.return_value = steam(2500)
        await self.worker.once()
        done = await self.get(task)
        self.assertEqual(done["status"], "completed")
        self.assertIsNone(done["next_check_at_utc"])
        self.assertEqual(done["price_cents"], 2500)
        self.assertEqual(done["calls_used"], 2)
        self.assertEqual((await self.price(quote))["id"], task["id"])
        self.assertFalse(await self.worker.once())
        events = await self.events()
        self.assertEqual(len(events), 1)
        self.assertNotIn(quote["title"], json.dumps(events, ensure_ascii=False))
        self.assertNotIn("¥", str(events))
        self.assertNotIn("purchase_url", str(done))
        self.assertEqual((await self.sql("SELECT status FROM concern_items"))[0]["status"], "resolved")
        self.assertEqual(self.fetch.await_count, 3)
        for call in self.fetch.await_args_list:
            self.assertEqual(call.args, ("https://store.steampowered.com/api/appdetails",))
            self.assertEqual(call.kwargs, {"params": {"appids": 413150, "cc": "cn", "l": "schinese"}})

    async def test_reprice_invalidates_previous_lease_and_keeps_pause_and_budget(self):
        task = await self.price(await self.quote())
        previous = await self.worker.claim()
        edited = await self.change(task, threshold_cents=1900)
        self.assertEqual((edited["status"], edited["threshold_cents"]), ("queued", 1900))
        self.assertIsNone(await self.worker._read(previous))
        await self.change(task, status="paused")
        edited = await self.change(task, threshold_cents=2000)
        self.assertEqual((edited["status"], edited["max_calls"], edited["calls_used"]), ("paused", 7, 1))
        self.assertFalse(await self.worker.once())
        await self.change(task, status="queued")
        self.fetch.return_value = steam(2200)
        self.assertTrue(await self.worker.once())
        self.assertEqual(await self.events(), [])
        await self.change(task, threshold_cents=2200)
        self.assertTrue(await self.worker.once())
        self.assertEqual(len(await self.events()), 1)
        response = await self.client.patch(self.base + "/" + task["id"], json={"threshold_cents": 100})
        self.assertEqual(response.status_code, 409)
        job = await self.discover()
        response = await self.client.patch(self.base + "/" + job["id"], json={"threshold_cents": 100})
        self.assertEqual(response.status_code, 422)

    async def test_price_wrong_currency_missing_or_conflicting_data_no_alert(self):
        task = await self.price(await self.quote())
        cases = [steam(price_overview={"currency": "USD", "initial": 4800, "final": 1}),
                 steam(price_overview=None), steam(steam_appid=123), steam(0), steam(-1), steam(True), steam(5000)]
        for response in cases:
            self.fetch.return_value = response
            await self.due(task)
            await self.worker.once()
            checked = await self.get(task)
            self.assertEqual(checked["price_cents"], 4800)
            self.assertTrue(checked["last_error"])
            self.assertEqual(await self.events(), [])
        self.assertEqual(checked["status"], "exhausted")
        self.assertFalse(await self.worker.once())
        self.assertEqual(self.fetch.await_count, 8)

    async def test_price_consent_scope_and_cancellation(self):
        lookup = self.base + "/prices/lookup"
        for body in ({"app_id": 413150, "consent": False}, {"app_id": "https://example.org/", "consent": True},
                     {"app_id": -1, "consent": True}, {"app_id": True, "consent": True}):
            self.assertEqual((await self.client.post(lookup, json=body)).status_code, 422)
        self.fetch.assert_not_awaited()
        token = await self.search()
        fields = {"token": token, "threshold_cents": 20, "interval_hours": 6, "max_calls": 7,
                  "request_id": "watch-price", "consent": True}
        self.assertEqual((await self.client.post(self.base + "/price", json=fields)).status_code, 409)
        quote = await self.quote()
        fields["token"] = quote["token"]
        for value in (1.1, "50", 0, -12, 100000000):
            result = await self.client.post(self.base + "/price", json={**fields, "threshold_cents": value})
            self.assertEqual(result.status_code, 422)
        self.assertEqual((await self.client.post("/api/sessions/another/errands/price", json=fields)).status_code, 409)
        task = await self.price(quote)
        await self.change(task, status="paused")
        self.assertFalse(await self.worker.once())
        await self.change(task, interval_hours=6)
        await self.change(task, status="queued")
        await self.change(task, status="cancelled")
        self.assertFalse(await self.worker.once())
        self.assertEqual(self.fetch.await_count, 2)
        self.assertEqual(await self.events(), [])

    async def test_upgrade_preserves_existing_watch_discovery_and_feedback(self):
        # Recreate a pre-price database inside this test's temporary directory.
        first = await self.discover()
        self.fetch.return_value = {"data": [subject(42)]}
        await self.worker.once()
        await self.post("/" + first["id"] + "/feedback", {"url": "https://bgm.tv/subject/42"})
        watch = await self.watch()
        await self.change(watch, status="paused")
        await self.sql("ALTER TABLE errands DROP COLUMN app_id")
        await self.sql("ALTER TABLE errands DROP COLUMN interest_id")
        await database.init_database()
        await database.init_database()
        self.assertEqual((await self.get(first))["kind"], "discover")
        self.assertTrue((await self.get(first))["items"][0]["disliked"])
        self.assertEqual((await self.get(watch))["status"], "paused")
        self.assertEqual((await self.get(watch))["kind"], "watch")
        self.assertEqual((await self.price(await self.quote()))["kind"], "price")
        self.assertEqual(len(await self.events()), 1)
        self.assertEqual(await self.sql("PRAGMA foreign_key_check"), [])

    async def test_stale_receipt_cannot_revive_notification(self):
        from backend.services.proactive_service import _transition
        task = await self.discover(interval_hours=24, max_calls=7)
        self.fetch.return_value = {"data": [subject(1)]}
        await self.worker.once()
        await self.sql("UPDATE proactive_events SET status='claimed',claim_token='old'")
        claimed = (await self.events())[0]
        await self.change(task, status="cancelled")
        async with database.get_db() as db:
            with self.assertRaises(ValueError):
                await _transition(db, claimed, "delivered")
        self.assertEqual((await self.events())[0]["status"], "cancelled")

    async def test_schedule_validation_and_removed_pet(self):
        for attrs in ({"interval_hours": 24}, {"max_calls": 7}, {"interval_hours": 2, "max_calls": 30},
                      {"interval_hours": 24, "max_calls": 7, "keywords": ["旅行", "音乐"]}):
            result = await self.client.post(self.base + "/discover",
                json={"consent": True, "request_id": "missing", "keywords": ["旅行"], **attrs})
            self.assertEqual(result.status_code, 422)
        task = await self.discover()
        result = await self.client.patch(self.base + "/" + task["id"], json={"interval_hours": 24})
        self.assertEqual(result.status_code, 422)
        await self.sql("DELETE FROM pet_sessions WHERE session_id=?", (self.sid,))
        self.assertFalse(await self.worker.once())
        self.assertEqual((await self.sql("SELECT status FROM errands"))[0]["status"], "cancelled")
        self.fetch.assert_not_awaited()

    async def test_cancel_requests_interrupt_inflight_network(self):
        started, interrupted = asyncio.Event(), asyncio.Event()

        async def hang(*args, **kwargs):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                interrupted.set()

        self.fetch.side_effect = hang
        await errand_worker.start()
        try:
            task = await self.discover()
            await asyncio.wait_for(started.wait(), 2)
            await self.change(task, status="cancelled")
            await asyncio.wait_for(interrupted.wait(), 2)
            self.assertEqual((await self.get(task))["status"], "cancelled")
            self.assertEqual(await self.events(), [])
        finally:
            await asyncio.wait_for(errand_worker.stop(), 3)


class SourceBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_required_data_and_no_redirects(self):
        calls = []

        def handler(request):
            calls.append(request)
            if request.url.host == "api.tvmaze.com":
                return httpx.Response(200, json=[])
            return httpx.Response(302, headers={"Location": "http://localhost:8080/private"})

        client = httpx.AsyncClient
        with patch.object(sources.httpx, "AsyncClient", side_effect=lambda **kw: client(transport=httpx.MockTransport(handler), **kw)):
            self.assertEqual(await sources.search_shows("Friends"), [])
            with self.assertRaisesRegex(sources.SourceError, "302"):
                await sources.discover("摄影")
        self.assertEqual(len(calls), 2)
        self.assertEqual(str(calls[0].url), "https://api.tvmaze.com/search/shows?q=Friends")
        self.assertEqual(calls[0].content, b"")
        self.assertEqual(calls[1].url.host, "api.bgm.tv")
        body = json.loads(calls[1].content)
        self.assertEqual(body["keyword"], "摄影")
        self.assertEqual(set(body), {"keyword", "sort", "filter"})
        for request in calls:
            self.assertNotIn("authorization", request.headers)
            self.assertNotIn("cookie", request.headers)
            self.assertNotIn("x-user-id", request.headers)

    async def test_size_timeout_and_non_json(self):
        client = httpx.AsyncClient
        cases = [(httpx.Response(200, content=b"not-json"), "格式"),
                 (httpx.Response(200, content=b"x" * 12), "过大"),
                 (httpx.ReadTimeout("private"), "超时"),
                 (httpx.ConnectError("private"), "网络")]
        for response, message in cases:
            def handler(request):
                if isinstance(response, Exception):
                    raise response
                return response
            with patch.object(sources, "MAX_BYTES", 10), patch.object(sources.httpx, "AsyncClient",
                    side_effect=lambda **kw: client(transport=httpx.MockTransport(handler), **kw)):
                with self.assertRaisesRegex(sources.SourceError, message) as caught:
                    await sources.search_shows("Friends")
                self.assertNotIn("private", str(caught.exception))
