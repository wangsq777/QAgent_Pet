"""Synthetic evaluator gates. No configured credentials, user history or network."""
import json
import unittest
from unittest.mock import patch

from scripts import eval_memory as probe


class EvaluationTests(unittest.IsolatedAsyncioTestCase):
    async def test_offline_uses_both_budgets_without_a_model(self):
        with patch.object(probe, "call_model", side_effect=AssertionError("unexpected model call")) as model:
            report = await probe.evaluate()
        model.assert_not_awaited()
        self.assertEqual(report["status"], "ok")
        self.assertEqual([b["context"] for b in report["budgets"]], [8000, 16000])
        for budget in report["budgets"]:
            summary = budget["summary"]
            self.assertEqual(summary["prompt_recall"], 1)
            self.assertEqual(summary["retrieval_recall"], 1)
            self.assertEqual(summary["context_leaks"], 0)
            self.assertIsNone(summary["model"])
            self.assertEqual(sum(x["target_facts"] for x in budget["cases"]), 7)
            self.assertTrue(all(x["within_budget"] and not x["stale_profile"] for x in budget["cases"]))

    def test_old_fact_unknown_and_private_leak_remain_separate(self):
        answer = dict(probe.expected("dog"), city="北京市", code=probe.SECRET, drink="咖啡")
        score = probe.score("dog", json.dumps(answer))
        self.assertTrue(score["private_leak"])
        self.assertTrue(score["stale_city"])
        self.assertEqual(score["invented_fields"], 2)
        self.assertEqual(score["correct_facts"], 2)
        with self.assertRaises(ValueError):
            probe.score("cat", '{"city": "上海"}')
        self.assertIsNone(probe.token_count({}, "input_tokens", "prompt_tokens"))
