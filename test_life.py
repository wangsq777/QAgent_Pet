"""Verify the private-space boundary across pets, users, edits and journal refreshes."""
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from backend import database
from backend.config import settings
from backend.services.llm_service import llm_service
from backend.services.memory_service import memory_service
from backend.services.memory_store import memory_store
from backend.services.memory_writer import memory_writer
from main import app


class PrivateSpaceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for target, key, value in (
            (database, "DATABASE_PATH", str(Path(tmp.name) / "test.db")),
            (settings, "EMBEDDING_API_URL", ""),
            (llm_service, "chat", AsyncMock(side_effect=AssertionError("unexpected model call"))),
        ):
            override = patch.object(target, key, value)
            override.start()
            self.addCleanup(override.stop)
        await database.init_database()
        self.dog, self.cat = str(uuid.uuid4()), str(uuid.uuid4())
        self.user = "local-" + uuid.uuid4().hex
        async with database.get_db() as db:
            await db.execute("INSERT INTO users(user_id,nickname) VALUES(?,'读者')", (self.user,))
            await db.executemany("INSERT INTO pet_sessions(session_id,user_id,pet_type) VALUES(?,?,?)",
                                 [(self.dog, self.user, "hot_dog"), (self.cat, self.user, "cold_cat")])
            await db.commit()
        headers = {"X-User-Id": self.user}
        if settings.API_KEY:
            headers["Authorization"] = "Bearer " + settings.API_KEY
        self.http = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=(self.user, 1)), base_url="http://127.0.0.1", headers=headers,
        )
        self.addAsyncCleanup(self.http.aclose)
        self.path = f"/api/sessions/{self.dog}"
        self.cat_path = f"/api/sessions/{self.cat}"

    async def get_life(self, *, cat=False, diary=True):
        resp = await self.http.get((self.cat_path if cat else self.path) + "/life", params={"diary": diary})
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    async def add(self, predicate, value):
        resp = await self.http.post(self.path + "/life/memories", json={"subject": predicate, "value": value})
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["memory_id"]

    async def test_private_manual_entries_sources_and_ownership(self):
        for subject in ("interest", "wish", "ongoing_topic", "person", "experience"):
            await self.add(subject, "内容-" + subject)
        items = (await self.get_life())["items"]
        self.assertEqual({item["category"] for item in items}, {"likes", "wishes", "ongoing", "people", "memories"})
        self.assertTrue(all(item["scope"] == "pet" for item in items))
        self.assertEqual((await self.get_life(cat=True))["items"], [])
        person = next(item for item in items if item["category"] == "people")
        self.assertFalse(person["shareable"])
        mid = person["memory_id"]
        detail = await self.http.get(self.path + "/life/sources/" + mid)
        self.assertEqual(detail.json()["sources"][0]["evidence"], "内容-person")
        other = await self.http.get(self.cat_path + "/life/sources/" + mid)
        self.assertEqual(other.status_code, 404)
        shared = await self.http.patch(self.path + "/memories/" + mid, json={"scope": "user"})
        self.assertEqual(shared.status_code, 422)
        for endpoint in ("/life", "/life/sources/" + mid):
            foreign = await self.http.get(self.path + endpoint, headers={"X-User-Id": "foreign"})
            self.assertEqual(foreign.status_code, 404)
        self.assertEqual((await self.http.post(self.path + "/life/memories",
                          json={"subject": "person", "value": "   "})).status_code, 422)

    async def test_correct_revoke_and_forget_update_choices_and_diary(self):
        source = await memory_service.save_message(self.dog, "user", "我喜欢小红书")
        await memory_service.save_message(self.dog, "assistant", "好呀。")
        mid, = await memory_writer.observe(self.dog, source)
        self.assertEqual((await self.get_life(cat=True))["items"][0]["content"], "小红书")
        shared = await self.http.get(self.cat_path + "/life/sources/" + mid)
        self.assertEqual(shared.json()["sources"], [{"type": "shared", "evidence": ""}])
        self.assertIn("我喜欢小红书", str((await self.get_life())["diary"]))
        self.assertEqual((await self.get_life(diary=False))["diary"], [])
        self.assertEqual((await self.get_life(cat=True))["diary"], [])

        async def first(path):
            result = await self.http.post(path + "/chat", json={"content": "我有十分钟"})
            return result.json()["action"]["options"][0].get("site")

        self.assertEqual(await first(self.cat_path), "xiaohongshu")
        address = self.path + "/memories/" + mid
        self.assertEqual((await self.http.patch(address, json={"scope": "pet"})).status_code, 200)
        self.assertNotIn("小红书", str(await self.get_life(cat=True)))
        self.assertNotEqual(await first(self.cat_path), "xiaohongshu")
        corrected = (await self.http.patch(address, json={"value": "短视频"})).json()["memory_id"]
        self.assertEqual(await first(self.path), "douyin")
        self.assertNotIn("小红书", str(await self.get_life()))
        await self.http.delete(self.path + "/memories/" + corrected)
        self.assertNotEqual(await first(self.path), "douyin")
        self.assertNotIn("短视频", str(await self.get_life()))
        self.assertEqual((await self.http.get(self.path + "/life/sources/" + corrected)).status_code, 404)
        llm_service.chat.assert_not_awaited()

    async def test_revocation_cancels_queued_exploration_and_rejects_stale_cards(self):
        from backend.services.errand_worker import ErrandWorker
        source = await memory_service.save_message(self.dog, "user", "我喜欢天文摄影")
        mid, = await memory_writer.observe(self.dog, source)
        endpoint = self.cat_path + "/errands"
        proposal = {"keywords": ["天文摄影"], "from_interest": True, "interval_hours": 24,
                    "max_calls": 7, "consent": True, "request_id": "first"}
        response = await self.http.post(endpoint + "/discover", json=proposal)
        self.assertEqual(response.status_code, 200, response.text)
        task_id = response.json()["id"]
        change = await self.http.patch(self.path + "/memories/" + mid, json={"scope": "pet"})
        self.assertEqual(change.status_code, 200, change.text)
        with patch("backend.services.errand_sources.discover", new_callable=AsyncMock) as discover:
            self.assertFalse(await ErrandWorker().once())
            discover.assert_not_awaited()
        task = (await self.http.get(endpoint + "/" + task_id)).json()
        self.assertEqual(task["status"], "cancelled")
        self.assertNotIn("天文摄影", str(task))
        stale = await self.http.post(endpoint + "/discover", json={**proposal, "request_id": "second"})
        self.assertEqual(stale.status_code, 409)

    async def test_forget_during_remote_read_discards_response_and_prevents_delivery(self):
        from backend.services.errand_worker import ErrandWorker
        mid = await self.add("interest", "自然纪录片")
        endpoint = self.path + "/errands"
        proposal = {"keywords": ["自然纪录片"], "from_interest": True, "consent": True, "request_id": "one"}
        task = (await self.http.post(endpoint + "/discover", json=proposal)).json()

        async def forget_while_reading(*args, **kwargs):
            resp = await self.http.delete(self.path + "/memories/" + mid)
            self.assertEqual(resp.status_code, 200)
            return []

        with patch("backend.services.errand_sources.discover", side_effect=forget_while_reading) as discover:
            self.assertTrue(await ErrandWorker().once())
            discover.assert_awaited_once()
        after = (await self.http.get(endpoint + "/" + task["id"])).json()
        self.assertEqual(after["status"], "cancelled")
        self.assertNotIn("自然纪录片", str(after))
        async with database.get_db() as db:
            count = await (await db.execute("SELECT COUNT(*) FROM proactive_events WHERE source_ref_id=?",
                                           (task["id"],))).fetchone()
            self.assertEqual(count[0], 0)

    async def test_diary_requires_real_kept_visit_and_uses_only_actual_turn_count(self):
        async with database.get_db() as db:
            await db.execute(
                """INSERT INTO pet_visits(visit_id,host_session_id,guest_pet_id,initiator_user_id,status,ended_at)
                   VALUES('visit-one',?,'cold_cat',?,'ended',CURRENT_TIMESTAMP)""", (self.dog, self.user))
            await db.execute(
                """INSERT INTO pet_visit_messages(msg_id,visit_id,speaker_pet_id,speaker_name,content,turn_index)
                   VALUES('msg','visit-one','hot_dog','小狗','不可作为用户事实',1)""")
            await db.commit()
        self.assertEqual((await self.get_life())["diary"], [])
        identity = await memory_store.identity(self.dog, self.user)
        mid = await memory_store.write(identity, {"kind": "episode", "predicate": "experience", "value": "摘要"},
                                       source_id="visit:visit-one", source_type="visit", speaker="pet", manual=True)
        diary = (await self.get_life())["diary"]
        self.assertEqual(diary[0]["sources"][0]["type"], "visit")
        self.assertIn("1 条发言", diary[0]["sources"][0]["evidence"])
        self.assertNotIn("摘要", str(diary))
        self.assertEqual((await self.get_life(cat=True))["diary"], [])
        await memory_store.forget(identity, mid)
        self.assertEqual((await self.get_life())["diary"], [])

    async def test_removing_diary_uses_current_pet_sources_and_preserves_original_chat(self):
        source = await memory_service.save_message(self.dog, "user", "今天散步了")
        await memory_service.save_message(self.dog, "assistant", "真好")
        entry, = (await self.get_life())["diary"]
        body = {"day": entry["date"], "source_ids": [source]}
        other = await self.http.post(self.cat_path + "/life/diary/remove", json=body)
        self.assertEqual(other.status_code, 409)
        result = await self.http.post(self.path + "/life/diary/remove", json=body)
        self.assertEqual(result.json(), {"removed": 1})
        self.assertEqual((await self.get_life())["diary"], [])
        async with database.get_db() as db:
            original = await (await db.execute("SELECT role,content FROM messages WHERE session_id=? ORDER BY rowid",
                                              (self.dog,))).fetchall()
            self.assertEqual([tuple(row) for row in original], [("user", "今天散步了"), ("assistant", "真好")])
        await memory_service.save_message(self.dog, "user", "今晚看电影")
        await memory_service.save_message(self.dog, "assistant", "好呀")
        diary = (await self.get_life())["diary"]
        self.assertIn("今晚看电影", str(diary))
        self.assertNotIn("今天散步了", str(diary))

    async def test_unanswered_hidden_and_local_messages_do_not_create_diary_entries(self):
        await memory_service.save_message(self.cat, "user", "另一只宠物的记录")
        await memory_service.save_message(self.cat, "assistant", "嗯。")
        await memory_service.save_message(self.dog, "user", "还没收到回复")
        await self.http.post(self.path + "/chat", json={"content": "打开《第一束光》"})
        dog = await self.get_life()
        cat = await self.get_life(cat=True)
        self.assertFalse(dog["diary"])
        self.assertNotEqual(dog["pet"]["topic"], cat["pet"]["topic"])
        self.assertNotIn("另一只宠物", str(dog))
