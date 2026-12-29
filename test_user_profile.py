"""Verify the local display profile against a legacy-format test database."""

import asyncio
import base64
import os
import sqlite3
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

import httpx

from backend import database
from backend.config import settings
from main import app


def avatar_png(width=1, pixels=None):
    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))

    header = struct.pack(">IIBBBBB", width, 1, 8, 6, 0, 0, 0)
    scanline = pixels if pixels is not None else b"\0" + b"\x38\x66\x46\xff" * width
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
           + chunk(b"IDAT", zlib.compress(scanline)) + chunk(b"IEND", b""))
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


class UserProfileTests(unittest.IsolatedAsyncioTestCase):
    path = "/api/users/me"

    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        db_path = Path(directory.name) / "profile.db"
        legacy = sqlite3.connect(db_path)
        try:
            legacy.execute("""CREATE TABLE users (
                user_id TEXT PRIMARY KEY, nickname TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )""")
            legacy.executemany("INSERT INTO users (user_id, nickname) VALUES (?, ?)",
                               [("alice", "旧名称"), ("bob", "另一个用户")])
            legacy.commit()
        finally:
            legacy.close()

        for stub in (patch.object(database, "DATABASE_PATH", str(db_path)),
                     patch.object(settings, "API_KEY", "profile-test-key"),
                     patch.dict(os.environ, {"QAGENT_BACKUP_DIR": str(Path(directory.name) / "backups")})):
            stub.start()
            self.addCleanup(stub.stop)
        await database.init_database()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1",
                                        headers={"X-User-Id": "alice", "Authorization": "Bearer profile-test-key"})
        self.addAsyncCleanup(self.client.aclose)

    async def test_migrates_and_persists_avatar_and_nickname(self):
        original = await self.client.get(self.path)
        self.assertEqual(original.json(), {"nickname": "旧名称", "avatar_url": None})
        self.assertEqual(original.headers["Cache-Control"], "no-store")

        avatar = avatar_png()
        uploaded = await self.client.patch(self.path, json={"avatar_url": avatar})
        self.assertEqual(uploaded.status_code, 200, uploaded.text)
        self.assertEqual(uploaded.json(), {"nickname": "旧名称", "avatar_url": avatar})
        renamed = await self.client.patch(self.path, json={"nickname": "  小雨  "})
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.json(), {"nickname": "小雨", "avatar_url": avatar})

        await database.init_database()
        self.assertEqual((await self.client.get(self.path)).json(), {"nickname": "小雨", "avatar_url": avatar})
        cleared = await self.client.patch(self.path, json={"avatar_url": None})
        self.assertEqual(cleared.status_code, 200)
        self.assertEqual(cleared.json(), {"nickname": "小雨", "avatar_url": None})

    async def test_current_identity_and_missing_account_defaults(self):
        missing = {"X-User-Id": "missing"}
        result = await self.client.get(self.path, headers=missing)
        self.assertEqual(result.json(), {"nickname": "主人", "avatar_url": None})
        self.assertEqual((await self.client.patch(self.path, headers=missing, json={"nickname": "新用户"})).status_code, 404)
        self.assertEqual((await self.client.get(self.path, headers={"Authorization": ""})).status_code, 401)
        impersonation = await self.client.patch(self.path, json={"user_id": "bob", "nickname": "另一个名字"})
        self.assertEqual(impersonation.status_code, 422)
        await self.client.patch(self.path, json={"nickname": "Alice"})
        other = await self.client.get(self.path, headers={"X-User-Id": "bob"})
        self.assertEqual(other.json(), {"nickname": "另一个用户", "avatar_url": None})

    async def test_rejects_invalid_names_and_avatars_without_partial_updates(self):
        unsupported_images = [
            "https://example.invalid/avatar.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,?",
            avatar_png()[:-8], avatar_png(width=257), avatar_png(pixels=b"\0" * 6),
            "data:image/png;base64," + "A" * 400_000,
        ]
        invalid_changes = [
            {}, {"nickname": None}, {"nickname": "　 "}, {"nickname": "甲" * 21}, {"nickname": "多\n行"},
            *({"avatar_url": image, "nickname": "不应保存"} for image in unsupported_images),
        ]
        for changes in invalid_changes:
            with self.subTest(fields=list(changes)):
                result = await self.client.patch(self.path, json=changes)
                self.assertEqual(result.status_code, 422)
        self.assertEqual((await self.client.get(self.path)).json(), {"nickname": "旧名称", "avatar_url": None})

    async def test_independent_concurrent_updates_keep_both_fields(self):
        avatar = avatar_png()
        rename, upload = await asyncio.gather(
            self.client.patch(self.path, json={"nickname": "新名称"}),
            self.client.patch(self.path, json={"avatar_url": avatar}),
        )
        self.assertEqual((rename.status_code, upload.status_code), (200, 200))
        self.assertEqual((await self.client.get(self.path)).json(), {"nickname": "新名称", "avatar_url": avatar})
