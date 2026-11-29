"""Regression tests for grounded tutoring, persisted reading state and legacy sessions."""
import asyncio
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from backend import database
from backend.config import settings
from backend.services.github_service import github_service
from backend.services.learning_service import llm_service
from main import app


REVISION = "a" * 40
FILES = [{"path": "main.py", "content": "def start():\n    return route()\n"},
         {"path": "core/route.py", "content": "def route():\n    return 42\n"}]
CHAPTER = {"chapter_id": 1, "title": "从入口到路由", "learning_goal": "找到 start 的下一跳",
           "focus_paths": [f["path"] for f in FILES]}


class LearningCompanionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.replace(database, "DATABASE_PATH", str(Path(temp.name) / "learn.db"))
        await database.init_database()
        self.user = "learn-" + uuid.uuid4().hex
        headers = {"X-User-Id": self.user}
        if settings.API_KEY:
            headers["Authorization"] = f"Bearer {settings.API_KEY}"
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(self.user, 123)),
                                        base_url="http://127.0.0.1", headers=headers)
        self.addAsyncCleanup(self.client.aclose)
        self.fetch = self.replace(github_service, "fetch_chapter_files", AsyncMock(return_value=FILES))
        self.chat = self.replace(llm_service, "chat", AsyncMock(return_value=json.dumps({
            "answer": "看这里 [[1:2]]，没有这一行 [[2:999]]", "next_step": "找到 route 的返回值", "verdict": "correct"
        }, ensure_ascii=False)))

    def replace(self, obj, name, value):
        change = patch.object(obj, name, value)
        result = change.start()
        self.addCleanup(change.stop)
        return result

    async def session(self, **options):
        body = {"pet_id": "mouse", "github_url": "https://github.com/demo/app", "outline": [CHAPTER], **options}
        response = await self.client.post("/api/learning/sessions", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        self.sid = response.json()["learning_session_id"]
        self.base = "/api/learning/sessions/" + self.sid
        self.chapter = self.base + "/chapters/1"

    async def ask(self, action, question, **extra):
        return await self.client.post(self.base + "/ask", json={
            "action": action, "question": question, "chapter_id": 1, **extra})

    async def test_trace_includes_evidence_history_and_persists_checkpoint(self):
        await self.session(revision=REVISION, study_mode="trace")
        opened = await self.client.post(self.chapter + "/open")
        self.assertEqual(opened.json()["revision"], REVISION)
        pos = await self.client.put(self.chapter + "/position", json={"path": FILES[1]["path"], "line": 2})
        self.assertEqual(pos.status_code, 200)
        lecture_inputs = []

        async def stream(messages, *args, **kwargs):
            lecture_inputs.append(messages)
            yield "从 start 出发 [[1:1-2]]，它调用谁？"

        self.replace(llm_service, "stream_chat", stream)
        lesson = await self.client.post(self.chapter + "/teach-stream")
        self.assertIn("#L1-L2", lesson.text)
        await self.client.post(self.chapter + "/teach")
        self.assertEqual(len(lecture_inputs), 1)
        self.assertIn("只问一个", lecture_inputs[0][0]["content"])
        self.chat.assert_not_awaited()
        first = await self.ask("hint", "入口怎么找？")
        self.assertEqual(first.status_code, 200)
        second = await self.ask("answer", "start 调用 route", passage="return route()")
        self.assertEqual(second.json()["metadata"]["practice"], "assisted")
        self.assertIn("/blob/" + REVISION + "/main.py#L2", second.json()["answer"])
        self.assertNotIn("#L999", second.json()["answer"])
        model_input = self.chat.await_args.args[0][1]["content"]
        for fragment in ("2:     return route()", "从 start 出发", "入口怎么找？", "core/route.py", "start 调用 route"):
            self.assertIn(fragment, model_input)
        self.assertEqual(self.chat.await_count, 2)
        await self.client.post(self.base + "/pause")
        recovered = (await self.client.post(self.chapter + "/open")).json()["checkpoint"]
        self.assertEqual((recovered["focus_path"], recovered["focus_line"]), ("core/route.py", 2))
        self.assertEqual(recovered["next_step"], "找到 route 的返回值")
        detail = (await self.client.get(self.base)).json()
        self.assertEqual((detail["study_mode"], detail["status"]), ("trace", "active"))
        self.assertEqual(len(detail["messages"]), 5)
        self.fetch.assert_awaited_once_with("demo", "app", REVISION, CHAPTER["focus_paths"])
        check = await self.ask("verify", "核验调用链")
        self.assertEqual(check.status_code, 200)
        self.assertEqual(self.chat.await_args.kwargs["caller"], "learning_verify")

    async def test_failed_turn_is_retryable_and_private(self):
        await self.session(revision=REVISION, study_mode="trace")
        denied = await self.client.post(self.chapter + "/open", headers={"X-User-Id": "someone-else"})
        self.assertEqual(denied.status_code, 403)
        self.fetch.assert_not_called()
        self.assertEqual((await self.client.put(self.chapter + "/position",
                                                json={"path": "fake.py", "line": 12})).status_code, 400)
        success = self.chat.return_value
        self.chat.return_value = None
        self.assertEqual((await self.ask("answer", "route")).status_code, 503)
        self.assertFalse((await self.client.get(self.base)).json()["messages"])
        self.chat.return_value = success
        self.assertEqual((await self.ask("answer", "route")).json()["metadata"]["practice"], "independent")

    async def test_overlapping_turns_never_commit_split_pairs(self):
        await self.session(revision=REVISION)
        await self.client.post(self.chapter + "/open")
        gate = asyncio.Event()
        count = 0

        async def overlap(*args, **kwargs):
            nonlocal count
            count += 1
            if count == 2:
                gate.set()
            await asyncio.wait_for(gate.wait(), 3)
            return '{"answer": "反馈"}'

        self.chat.side_effect = overlap
        responses = await asyncio.gather(self.ask("ask", "甲"), self.ask("ask", "乙"))
        self.assertEqual(sorted(r.status_code for r in responses), [200, 409])
        self.assertEqual([m["role"] for m in (await self.client.get(self.base)).json()["messages"]], ["user", "pet"])

    async def test_old_session_keeps_lesson_and_pins_on_first_question(self):
        await self.session()
        async with database.get_db() as db:
            await db.execute("INSERT INTO learning_messages(id,session_id,chapter_id,role,content) "
                             "VALUES('original',?,1,'teacher','旧导读内容')", (self.sid,))
            await db.commit()
        lesson = await self.client.post(self.chapter + "/teach")
        self.assertEqual(lesson.json()["teacher_content"], "旧导读内容")
        self.fetch.assert_not_called()
        self.replace(github_service, "get_repo_info", AsyncMock(return_value={"default_branch": "trunk"}))
        pin = self.replace(github_service, "resolve_revision", AsyncMock(return_value=REVISION))
        answer = await self.ask("ask", "继续讲", target="teacher")
        self.assertEqual(answer.json()["target"], "teacher")
        self.assertIn("旧导读内容", self.chat.await_args.args[0][1]["content"])
        await self.client.post(self.chapter + "/open")
        pin.assert_awaited_once()
        self.assertEqual((await self.client.get(self.base)).json()["study_mode"], "overview")

    async def test_concurrent_completion_grants_chapter_and_final_bonus_once(self):
        await self.session(revision=REVISION)
        async with database.get_db() as db:
            await db.execute("INSERT INTO pet_sessions(session_id,user_id,pet_type) VALUES('the-pet',?,'mouse')",
                             (self.user,))
            await db.commit()
        pair = await asyncio.gather(*(self.client.post(self.chapter + "/complete") for _ in range(2)))
        self.assertEqual(sorted(r.json()["intimacy_change"] for r in pair), [0, 2])
        pair = await asyncio.gather(*(self.client.post(self.base + "/complete") for _ in range(2)))
        self.assertEqual(sorted(r.json()["intimacy_change"] for r in pair), [0, 5])
        self.assertEqual((await self.client.post(self.base + "/pause")).status_code, 409)
        async with database.get_db() as db:
            pet = await (await db.execute("SELECT intimacy FROM pet_sessions WHERE session_id='the-pet'")).fetchone()
            self.assertEqual(pet[0], 7)

    async def test_retry_replays_original_turn_and_new_task_gets_own_assessment(self):
        await self.session(revision=REVISION, study_mode="trace")
        await self.ask("hint", "给点提示")
        key = str(uuid.uuid4())
        first = await self.ask("answer", "start 调用 route", request_id=key)
        repeated = await self.ask("answer", "start 调用 route", request_id=key)
        self.assertEqual(first.json(), repeated.json())
        self.assertEqual(self.chat.await_count, 2)
        self.assertEqual(first.json()["metadata"]["practice"], "assisted")
        next_answer = await self.ask("answer", "返回 42")
        self.assertEqual(next_answer.json()["metadata"]["practice"], "independent")
        self.assertEqual(next_answer.json()["metadata"]["exercise"], "找到 route 的返回值")

    async def test_old_schema_upgrade_is_repeatable_and_preserves_rows(self):
        # An existing installation predates the revision, mode and per-chapter table.
        legacy = str(Path(database.DATABASE_PATH).with_name("legacy.db"))
        self.replace(database, "DATABASE_PATH", legacy)
        async with database.get_db() as db:
            await db.execute("CREATE TABLE learning_sessions(id TEXT PRIMARY KEY,user_id TEXT,pet_id TEXT,status TEXT,"
                             "outline_json TEXT,current_chapter INTEGER)")
            await db.execute("INSERT INTO learning_sessions VALUES('old','learner','mouse','paused','[]',3)")
            await db.commit()
        await database.init_database()
        await database.init_database()
        async with database.get_db() as db:
            row = await (await db.execute("SELECT * FROM learning_sessions WHERE id='old'")).fetchone()
            self.assertEqual((row["current_chapter"], row["status"], row["study_mode"], row["revision"]),
                             (3, "paused", "overview", None))

    async def test_analysis_pins_before_reading_tree_and_readme(self):
        self.replace(github_service, "get_repo_info", AsyncMock(return_value={
            "repo_full_name": "demo/app", "default_branch": "trunk"}))
        self.replace(github_service, "resolve_revision", AsyncMock(return_value=REVISION))
        tree = self.replace(github_service, "get_tree", AsyncMock(return_value=CHAPTER["focus_paths"]))
        readme = self.replace(github_service, "get_readme", AsyncMock(return_value="demo"))
        self.chat.return_value = json.dumps({"chapters": [CHAPTER]})
        response = await self.client.post("/api/learning/analyze", json={
            "github_url": "https://github.com/demo/app", "pet_id": "mouse", "study_mode": "trace"})
        self.assertEqual(response.json()["revision"], REVISION)
        self.assertEqual(response.json()["chapters"], [CHAPTER])
        tree.assert_awaited_once_with("demo", "app", REVISION)
        readme.assert_awaited_once_with("demo", "app", REVISION)

    async def test_model_404_offers_recovery_without_caching_a_failed_lesson(self):
        await self.session(revision=REVISION)
        async def unavailable(*args, **kwargs):
            response = httpx.Response(404, request=httpx.Request("POST", "https://example.org/messages"))
            response.raise_for_status()
            yield ""  # streaming provider interface
        self.replace(llm_service, "stream_chat", unavailable)
        stream = await self.client.post(self.chapter + "/teach-stream")
        self.assertIn("event: error", stream.text)
        self.assertIn("404", stream.text)
        self.assertFalse((await self.client.get(self.base)).json()["messages"])
        self.assertEqual((await self.client.post(self.chapter + "/open")).json()["files"], FILES)
