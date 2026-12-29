"""Interactive-story round trips through real HTTP routes and a private SQLite file."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from backend import database
from backend.config import settings
from backend.routers.stories import ROLES, SCENES
from main import app


class StoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        storage = patch.object(database, "DATABASE_PATH", str(Path(directory.name) / "story.db"))
        storage.start()
        self.addCleanup(storage.stop)
        await database.init_database()
        headers = {"X-User-Id": "story-reader"}
        if settings.API_KEY:
            headers["Authorization"] = f"Bearer {settings.API_KEY}"
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                        base_url="http://127.0.0.1/api/", headers=headers)
        self.addAsyncCleanup(self.client.aclose)

    async def start(self, role="keeper"):
        response = await self.client.post("stories", json={"role_id": role})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def choose(self, save, choice_id):
        response = await self.client.post(f"stories/{save['save_id']}/choices",
                                          json={"revision": save["revision"], "choice_id": choice_id})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def test_resume_next_day_fork_and_fresh_story(self):
        with patch("backend.routers.stories.utc_iso", return_value="2026-12-24T11:00:00Z"):
            save = await self.choose(await self.start(), "beam")
            save = await self.choose(save, "letter")
        await database.init_database()
        with patch("backend.routers.stories.utc_iso", return_value="2026-12-25T11:00:00Z"):
            resumed = (await self.client.get("stories")).json()["saves"][0]
            self.assertEqual(resumed, save)
            self.assertEqual(resumed["role_id"], "keeper")
            self.assertEqual(resumed["history"][-1]["title"], "一双很小的手")
            ended = await self.choose(resumed, "reply")
            self.assertFalse(ended["choices"])
        branch = (await self.client.post(f"stories/{save['save_id']}/fork", json={"step": 1})).json()
        self.assertNotEqual(branch["save_id"], save["save_id"])
        self.assertEqual(branch["history"], save["history"][:1])
        branch = await self.choose(branch, "fleet")
        other_ending = await self.choose(branch, "festival")
        self.assertNotEqual(ended["title"], other_ending["title"])
        fresh = await self.start("builder")
        library = (await self.client.get("stories")).json()["saves"]
        self.assertEqual({item["save_id"]: item for item in library},
                         {item["save_id"]: item for item in [fresh, ended, other_ending]})

    async def test_owner_isolation_and_invalid_decisions(self):
        save = await self.start("builder")
        foreign = {"X-User-Id": "other-reader"}
        self.assertEqual((await self.client.get("stories", headers=foreign)).json()["saves"], [])
        self.assertEqual((await self.client.post("stories", json={"role_id": "missing"})).status_code, 422)
        for action, data in (("choices", {"revision": 0, "choice_id": "dawn"}), ("fork", {"step": 0})):
            path = f"stories/{save['save_id']}/{action}"
            self.assertEqual((await self.client.post(path, json=data, headers=foreign)).status_code, 404)
            self.assertEqual((await self.client.post(path, json=data)).status_code, 422)
        self.assertEqual((await self.client.get("stories")).json()["saves"], [save])

    async def test_two_windows_do_not_overwrite_a_decision(self):
        save = await self.start()
        path = f"stories/{save['save_id']}/choices"
        results = await asyncio.gather(*(self.client.post(path, json={"choice_id": choice, "revision": 0})
                                         for choice in ("beam", "pier")))
        self.assertEqual(sorted(resp.status_code for resp in results), [200, 409])
        winner = next(resp.json() for resp in results if resp.status_code == 200)
        self.assertEqual((await self.client.get("stories")).json()["saves"], [winner])

    def test_every_route_has_a_reachable_ending(self):
        reached = set()

        def visit(scene_id, path):
            self.assertNotIn(scene_id, path, "cycle in story route")
            reached.add(scene_id)
            for target in SCENES[scene_id].choices:
                visit(target, path + [scene_id])

        for role in ROLES:
            visit(role, [])
        self.assertEqual(reached, set(SCENES))
        self.assertEqual(sum(not scene.choices for scene in SCENES.values()), 4)
