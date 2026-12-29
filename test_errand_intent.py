"""No network or model calls before the user has reviewed the proposed query."""
import unittest
from unittest.mock import patch, AsyncMock

from backend.services.errand_intent import detect_errand, memory_store


class IntentTests(unittest.IsolatedAsyncioTestCase):
    session = {'user_id': 'owner', 'session_id': 'current'}

    async def test_minimal_local_topics(self):
        with patch.object(memory_store, 'identity', AsyncMock(return_value=self.session)) as identity, \
             patch.object(memory_store, 'profile', AsyncMock(return_value={
                 'interests': '摄影，摄影,科幻', 'occupation': 'private',
             })):
            for text in ['去看看有什么好玩的', '出去逛逛', '给我找点乐子']:
                result = await detect_errand(None, self.session, text)
                self.assertEqual(result['action'], {'type': 'discover', 'topics': ['摄影', '科幻']})
            identity.assert_awaited_with('current', 'owner')

    async def test_watch_proposal_needs_confirmation(self):
        for text, title in [('这部剧更新了叫我', ''), ('《星光》更新时通知我', '星光')]:
            result = await detect_errand(None, self.session, text)
            self.assertEqual(result['action'], {'type': 'track', 'title': title})
        for text in ['别去看看有什么好玩的', '更新了我的工作计划', '昨天的小说好玩吗', '不想追剧', '我有十分钟，陪我摸会鱼']:
            self.assertIsNone(await detect_errand(None, self.session, text))
        self.assertEqual((await detect_errand(None, self.session, '我的委托'))['action']['type'], 'inbox')
