from datetime import date, timedelta
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from backend.routers import planner


class PlannerTests(IsolatedAsyncioTestCase):
    def test_gift_budget_changes_and_preparation_cutoff(self):
        today = date(2026, 12, 25)
        plan = planner.Plan(kind='gift', budget=80, interest='photo', day=today + timedelta(days=5))
        self.assertTrue(planner.shortlist(plan, today, None)[0]['matches'])
        plan.budget = 79
        self.assertFalse(any(r['matches'] for r in planner.shortlist(plan, today, None)))
        plan.budget = 120
        plan.day -= timedelta(days=1)
        self.assertFalse(any(r['matches'] for r in planner.shortlist(plan, today, None)))
        plan.day = today - timedelta(days=1)
        with self.assertRaises(HTTPException):
            planner.shortlist(plan, today, None)

    async def test_outing_consent_and_disruption(self):
        today = planner.localize(None, 'Asia/Shanghai').date()
        plan = planner.Plan(kind='outing', day=today + timedelta(days=2), city='杭州', budget=100, interest='walk')
        mock = AsyncMock(return_value={'indoor':True})
        with patch.object(planner, 'owned', AsyncMock()), patch.object(planner, 'forecast', mock):
            local = await planner.compare('test',plan,None)
            self.assertTrue(local['items'][0]['outdoors'])
            mock.assert_not_awaited()
            plan.weather = True
            raining = await planner.compare('test',plan,None)
            self.assertTrue(raining['items'])
            self.assertFalse(any(r['outdoors'] for r in raining['items']))
            mock.assert_awaited_once_with('杭州', plan.day)
            mock.return_value = None
            self.assertIn('未能核实', (await planner.compare('test',plan,None))['warning'])
