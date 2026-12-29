"""Reading progress regressions against an isolated SQLite database."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, Request

from backend import database
from backend.routers.leisure import router
from backend.services.novel_import_service import parse_novel
from backend.services.novel_storage_service import import_book


class NovelProgressTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        db_patch = patch.object(database, "DATABASE_PATH", str(Path(directory.name) / "reading.db"))
        db_patch.start()
        self.addCleanup(db_patch.stop)
        await database.init_database()
        async with database.get_db() as db:
            await db.executemany("INSERT INTO users(user_id,nickname) VALUES(?,'测试')", [("reader",), ("other",)])
            await db.commit()

        app = FastAPI()
        app.include_router(router)

        @app.middleware("http")
        async def identify(request: Request, call_next):
            request.state.user_id = request.headers.get("X-User-Id", "reader")
            return await call_next(request)

        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test/api/leisure/")
        self.addAsyncCleanup(self.client.aclose)
        self.book = await self.make_book("自己的书")
        self.endpoint = f"novels/{self.book}/progress"

    async def make_book(self, title, user="reader"):
        sample = "第一章 风\r\n第一段\r\n \r\n第二段\n第三段\n第二章 雨\n开头\n结尾"
        parsed = parse_novel(sample.encode(), filename=f"{title}.txt")
        async with database.get_db() as db:
            return (await import_book(db, user_id=user, parsed=parsed))["book_id"]

    def payload(self, request_id="start", when="00", **values):
        return dict({
            "chapter_id": f"{self.book}.0", "position": 0, "percent": 0, "content_version": "1.0.0",
            "client_updated_at_utc": f"2026-12-23T01:02:{when}Z", "request_id": request_id,
        }, **values)

    async def test_restart_and_completion(self):
        response = await self.client.put(self.endpoint, json=self.payload())
        self.assertEqual(response.json()["status"], "reading")
        self.assertEqual(response.json()["percent"], 0)
        chapter = f"{self.book}.1"
        valid = self.payload("half", "01", position=1, percent=1/6)
        self.assertEqual((await self.client.put(self.endpoint, json=valid)).status_code, 200)
        await database.init_database()
        saved = (await self.client.get(self.endpoint)).json()["progress"]
        self.assertEqual((saved["position"], saved["last_chapter_id"]), (1, valid["chapter_id"]))
        for bad in [dict(position=3), dict(content_version="other"), dict(percent=1),
                    dict(chapter_id=chapter, percent=1), dict(chapter_id="builtin.first-light.1")]:
            response = await self.client.put(self.endpoint, json=self.payload("bad", "02", **bad))
            self.assertEqual(response.status_code, 422, response.text)
        opening = self.payload("opening", "03", chapter_id=chapter, percent=.5)
        self.assertEqual((await self.client.put(self.endpoint, json=opening)).json()["status"], "reading")
        final = self.payload("done", "04", chapter_id=chapter, position=1, percent=1)
        self.assertEqual((await self.client.put(self.endpoint, json=final)).json()["status"], "completed")

    async def test_delayed_duplicate_concurrent_and_backward_reading(self):
        async def write(body):
            response = await self.client.put(self.endpoint, json=body)
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        await write(self.payload())
        await asyncio.gather(*[
            write(self.payload(f"request-{i}", f"00.00{i}", position=i % 3, percent=(i % 3)/6))
            for i in (2, 5, 4, 3, 1)
        ])
        for other in [self.payload("stale", "00"), self.payload("tied", "00.005"), self.payload("request-5", "08")]:
            saved = await write(other)
            self.assertEqual((saved["position"], saved["request_id"]), (2, "request-5"))
        self.assertEqual((await write(self.payload("reread", "09")))["position"], 0)

    async def test_recap_never_exposes_the_current_paragraph_or_later_chapters(self):
        recap = f"novels/{self.book}/recap"
        unknown = (await self.client.get(recap)).json()
        self.assertEqual(unknown["sections"], [])
        self.assertIn("你读到哪里了", unknown["message"])
        await self.client.put(self.endpoint, json=self.payload())
        self.assertEqual((await self.client.get(recap)).json()["sections"], [])
        await self.client.put(self.endpoint, json=self.payload("saved", "02", position=2, percent=1/3))
        await self.client.put(self.endpoint, json=self.payload("stale", "01", position=0))
        with patch("backend.services.novel_service._excerpt", side_effect=lambda text: text) as extract:
            saved = (await self.client.get(recap)).json()
        self.assertEqual(saved["request_id"], "saved")
        self.assertEqual(saved["sections"][0]["chapter_title"], "第一章 风")
        self.assertIn("第二段", extract.call_args.args[0])
        self.assertNotIn("第三段", extract.call_args.args[0])
        self.assertNotIn("第二章", str(saved))
        self.assertEqual((await self.client.get(recap, headers={"X-User-Id": "other"})).status_code, 404)
        async with database.get_db() as db:
            await db.execute("UPDATE novel_books SET content_version='2' WHERE book_id=?", (self.book,))
            await db.commit()
        self.assertEqual((await self.client.get(recap)).json()["sections"], [])
        await self.client.delete(f"novels/{self.book}")
        async with database.get_db() as db:
            cursor = await db.execute("SELECT 1 FROM novel_read_boundaries WHERE book_id=?", (self.book,))
            self.assertIsNone(await cursor.fetchone())

    async def test_recap_omits_skipped_chapters_and_respects_backward_reading(self):
        text = "第一章 海\n已读🐳\r\n　\r\n岸边\n第二章 跳过\n跳过的秘密\n第三章 山\n山脚\n未读结局"
        async with database.get_db() as db:
            parsed = parse_novel(text.encode(), filename="回顾.txt")
            self.book = (await import_book(db, user_id="reader", parsed=parsed))["book_id"]
        base = f"novels/{self.book}"
        await self.client.put(base + "/progress", json=self.payload("read", "01", position=1, percent=1/3))
        await self.client.put(base + "/progress", json=self.payload(
            "jump", "02", chapter_id=f"{self.book}.2", position=1, percent=5/6))
        review = (await self.client.get(base + "/recap")).json()
        self.assertEqual(review["sections"], [
            {"chapter_title": "第一章 海", "excerpt": "已读🐳 岸边"},
            {"chapter_title": "第三章 山", "excerpt": "山脚"},
        ])
        await self.client.put(base + "/progress", json=self.payload("back", "03", position=1, percent=1/6))
        self.assertEqual((await self.client.get(base + "/recap")).json()["sections"],
                         [{"chapter_title": "第一章 海", "excerpt": "已读🐳"}])

    async def test_recap_on_shared_book_is_private_and_legacy_bookmarks_fail_closed(self):
        base = "novels/builtin.first-light"
        for index in (1, 2):
            payload = self.payload(str(index), f"0{index}", chapter_id=f"builtin.first-light.{index}", percent=.5)
            await self.client.put(base + "/progress", json=payload)
        recap = base + "/recap"
        self.assertIn("第一章 早安", (await self.client.get(recap)).text)
        self.assertEqual((await self.client.get(recap, headers={"X-User-Id": "other"})).json()["sections"], [])
        async with database.get_db() as db:
            await db.execute("DELETE FROM novel_read_boundaries WHERE chapter_id='builtin.first-light.2'")
            await db.commit()
        self.assertEqual((await self.client.get(recap)).json()["sections"], [])

    async def test_recent_only_visible_books_ordered_and_limited(self):
        headers = {"X-User-Id": "other"}
        self.assertEqual((await self.client.get(self.endpoint, headers=headers)).status_code, 404)
        self.assertEqual((await self.client.put(self.endpoint, headers=headers, json=self.payload())).status_code, 404)
        books = [self.book] + [await self.make_book(f"书{i}") for i in range(5)]
        private = await self.make_book("未授权", "other")
        for i, book in enumerate(books + [private]):
            payload = self.payload(f"read-{i}", f"00.00{i}", chapter_id=f"{book}.0", position=1, percent=1/6)
            response = await self.client.put(f"novels/{book}/progress", json=payload, headers=headers if book == private else {})
            self.assertEqual(response.status_code, 200, response.text)
        async with database.get_db() as db:
            await db.execute("UPDATE novel_books SET status='hidden' WHERE book_id=?", (books[-1],))
            # Even a stale progress row cannot reveal an import after access changes.
            await db.execute("UPDATE novel_books SET owner_user_id='other' WHERE book_id=?", (books[-2],))
            await db.commit()
        result = (await self.client.get("recent-reading")).json()["books"]
        self.assertEqual([item["book_id"] for item in result], books[3:0:-1])
        self.assertEqual(result[0], dict(book_id=books[3], title="书2", chapter_title="第一章 风",
                                         position=1, percent=1/6))
