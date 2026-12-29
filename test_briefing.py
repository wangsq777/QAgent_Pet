"""Exercise private timeline processing and the opt-in Wikipedia boundary offline."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, patch
from urllib.parse import quote

import httpx
from fastapi import FastAPI

from backend import database
from backend.auth import AuthMiddleware
from backend.config import settings
from backend.routers import briefing


class EvidenceTests(TestCase):
    def test_explicit_dates_evidence_and_mixed_claims(self):
        events, warnings = briefing.timeline([
            ({"name": "论坛"}, "2026年5月4日，春日音乐节开幕。\n2026年5月2日，网传春日音乐节取消。"),
            ({"name": "主办方公告"}, "2026-05-02，主办方否认春日音乐节取消。2026/5/4，主办方确认春日音乐节开幕。"),
        ])
        self.assertFalse(warnings)
        self.assertEqual([e["date"] for e in events], ["2026-05-02"] * 2 + ["2026-05-04"] * 2)
        self.assertEqual([e["kind"] for e in events], ["rumor", "response", "record", "confirmed_by_source"])
        self.assertEqual([e["comparison"] for e in events], ["conflict"] * 2 + ["consistent"] * 2)
        self.assertEqual(events[1]["quote"], "2026-05-02，主办方否认春日音乐节取消。")
        self.assertEqual(events[1]["source"], {"name": "主办方公告"})

    def test_date_ambiguity_repetition_and_no_implicit_confirmation(self):
        text = ("昨天，警方确认活动延期。5月4日活动开幕。2025年2月29日，日期有误。"
                "2024年3月1日至2024年3月3日，活动举行。2024.2.29，网传官方确认春日音乐节取消。"
                "2024.2.29，网传官方确认春日音乐节取消。")
        events, warnings = briefing.timeline([({"name": "同一来源"}, text)] * 2)
        self.assertIn("4 句", warnings[0])
        self.assertEqual(len(events), 2)
        for e in events:
            self.assertEqual(e["kind"], "rumor")
            self.assertEqual(e["comparison"], "")
        for sentence in ["消息未经核实", "警方尚未确认", "传闻已获官方确认", "网传开幕", "官方确认开幕？"]:
            self.assertEqual(briefing.classify(sentence), "rumor", sentence)
        for sentence in ["警方回应", "活动公告", "主辦方否認", "网传内容不属实"]:
            self.assertEqual(briefing.classify(sentence), "response", sentence)

    def test_repetition_across_sources_is_not_proof(self):
        docs = [({"name": label}, "2026-03-24，传言展览取消。") for label in ["A", "B"]]
        events, _ = briefing.timeline(docs)
        self.assertTrue(all(item["kind"] == "rumor" and item["comparison"] == "consistent" for item in events))


class BriefingAPITests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for obj, key, value in [(database, "DATABASE_PATH", str(Path(tmp.name) / "test.db")),
                                (settings, "API_KEY", "test-key")]:
            stub = patch.object(obj, key, value)
            stub.start()
            self.addCleanup(stub.stop)
        await database.init_database()
        async with database.get_db() as db:
            await db.execute("INSERT INTO users(user_id,nickname) VALUES('alice', '读者')")
            await db.execute("INSERT INTO pet_sessions(session_id,user_id,pet_type) VALUES('dog','alice','hot_dog')")
            await db.commit()
        app = FastAPI()
        app.add_middleware(AuthMiddleware)
        app.include_router(briefing.router)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1",
                                        headers={"X-User-Id": "alice", "Authorization": "Bearer test-key"})
        self.addAsyncCleanup(self.client.aclose)
        self.path = "/api/sessions/dog/briefing"
        self.url = briefing.WIKI + quote("春日音乐节")
        self.notes = [{"source": "私密备注", "text": "2026-05-01，我预订了门票。"}]

    async def test_auth_and_consent_before_network(self):
        with patch.object(briefing, "wiki_extract", AsyncMock()) as fetch:
            for headers, status in [({"Authorization": "wrong"}, 401), ({"X-User-Id": "bob"}, 404)]:
                response = await self.client.post(self.path, headers=headers, json={"url": self.url, "consent": True})
                self.assertEqual(response.status_code, status)
            for body in [{}, {"url": self.url}, {"url": self.url, "consent": "true"},
                         {"materials": self.notes * 5}, {"materials": [{"source": "A", "text": "   "}]}]:
                response = await self.client.post(self.path, json=body)
                self.assertEqual(response.status_code, 422)
            response = await self.client.post(self.path, json={"materials": self.notes})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["events"][0]["quote"], self.notes[0]["text"])
            fetch.assert_not_awaited()

    async def test_only_plain_article_links(self):
        bad = ["https://127.0.0.1/", "http://zh.wikipedia.org/wiki/X", "https://zh.wikipedia.org.evil/wiki/X",
               "https://x@zh.wikipedia.org/wiki/X", "https://zh.wikipedia.org:443/wiki/X",
               "https://zh.wikipedia.org@evil.test/wiki/X", "https://zh.wikipedia.org/w/index.php?title=X"]
        bad.extend(briefing.WIKI + s for s in ["", ".", "..", "%2Fabc", "A?x", "A#id", "A%7CB",
                                               "A%0Ab", "%3ASpecial%3A", "%ff", "%252f", "A%23b", "A/B"])
        with patch.object(briefing, "wiki_extract", AsyncMock()) as fetch:
            for url in bad:
                response = await self.client.post(self.path, json={"url": url, "consent": True})
                self.assertEqual(response.status_code, 422, url)
            fetch.assert_not_awaited()

    async def test_only_title_sent_to_fixed_api_no_credentials_or_notes(self):
        def wiki(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(str(request.url).split("?")[0], briefing.API)
            self.assertEqual(request.url.params["titles"], "春日音乐节")
            self.assertNotIn("authorization", request.headers)
            self.assertNotIn("x-user-id", request.headers)
            self.assertNotIn("cookie", request.headers)
            self.assertFalse(request.content)
            self.assertNotIn("私密", str(dict(request.url.params)))
            self.assertNotIn("门票", str(dict(request.url.params)))
            page = {"ns": 0, "extract": "2026年5月2日，音乐节开幕。"}
            return httpx.Response(200, json={"query": {"pages": [page]}})

        result = await self.external(wiki)
        self.assertFalse(result["warnings"])
        self.assertEqual(len(result["events"]), 2)
        source = result["events"][1]["source"]
        self.assertEqual(source["url"], self.url)
        self.assertIn("checked_at_utc", source)
        self.assertEqual(result["events"][1]["kind"], "record")

    async def external(self, handler):
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        with patch.object(briefing.httpx, "AsyncClient", return_value=client) as factory:
            response = await self.client.post(self.path, json={"url": self.url, "consent": True, "materials": self.notes})
            self.assertEqual(response.status_code, 200)
            self.assertFalse(factory.call_args.kwargs["follow_redirects"])
        return response.json()

    async def test_offline_redirect_missing_oversize_or_invalid_preserves_local_notes(self):
        def offline(_):
            raise httpx.ConnectError("offline")

        for handler in [offline, lambda _: httpx.Response(302, headers={"Location": "https://example.org"}),
                        lambda _: httpx.Response(200, json={"query": {"pages": [{"ns": 0, "missing": True}]}}),
                        lambda _: httpx.Response(200, json={"query": {"pages": [{"ns": 0, "redirect": True, "extract": "2026-05-03，跳转。"}]}}),
                        lambda _: httpx.Response(200, content=b"a" * 1_000_001),
                        lambda _: httpx.Response(200, content=b"not-json")]:
            data = await self.external(handler)
            self.assertEqual(len(data["events"]), 1)
            self.assertEqual(data["sources"], [{"name": "私密备注"}])
            self.assertIn("未能读取", data["warnings"][0])
