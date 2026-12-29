"""One lease covers exactly one remote read. Save results and notifications atomically."""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import timedelta

from backend.database import get_db
from backend.logging_config import get_logger
from . import errand_sources as sources
from .errand_service import change, dump, one, steps, sync_concern, yuan
from .proactive_service import _insert_materialized_event
from .time_service import ensure_utc, is_quiet_hours, next_quiet_end, utc_iso

logger = get_logger(__name__)
LIMIT = "已达到联网次数上限，不再自动检查。"


async def _allowed(db, task):
    if not await one(db, "SELECT 1 FROM pet_sessions WHERE session_id=? AND user_id=?",
                     (task["session_id"], task["user_id"])):
        return False
    if task["kind"] == "watch":
        return bool(await one(db, """SELECT 1 FROM concern_items WHERE concern_id=? AND session_id=? AND user_id=?
            AND status='active' AND consent_state='confirmed'""",
            (task["concern_id"], task["session_id"], task["user_id"])))
    return True


async def _choose(db, task, batches):
    """Filter seen links at commit time. Down-rank disliked categories for this pet."""
    user, session = task["user_id"], task["session_id"]
    options = {}
    for batch in batches:
        for rank, item in enumerate(batch):
            options.setdefault(item["url"], (rank, item))
    if not options:
        return []
    marks = ",".join("?" for _ in options)
    rows = await (await db.execute(f"""SELECT url,category,keyword,disliked FROM errand_seen
        WHERE user_id=? AND session_id=? AND (disliked=1 OR url IN ({marks}))""",
        (user, session, *options))).fetchall()
    bad_categories, bad_topics = set(), set()
    for row in rows:
        options.pop(row["url"], None)
        if row["disliked"]:
            bad_categories.add(row["category"])
            bad_topics.add(row["keyword"])
    ranked = sorted(options.values(), key=lambda pair: (
        pair[1]["category"] in bad_categories, pair[1]["keyword"] in bad_topics, pair[0]))
    picks = [item for rank, item in ranked[:3]]
    await db.executemany("""INSERT INTO errand_seen(user_id,session_id,url,errand_id,keyword,category)
        VALUES(?,?,?,?,?,?)""", [(user, session, item["url"], task["id"], item["keyword"], item["category"]) for item in picks])
    return picks


def _watch_result(previous, episode):
    key = episode["season"], episode["number"]
    label = f"第 {key[0]} 季第 {key[1]} 集" if episode["id"] else "尚无已播正片"
    if not previous:
        return f"已记录初次进度，{label}。", False
    old = previous["season"], previous["number"]
    if key < old or (key == old and previous["id"] != episode["id"]) or (key > old and (
            episode["id"] == previous["id"] or episode["aired_at_utc"] < previous.get("aired_at_utc", ""))):
        raise sources.SourceError("TVmaze 的集数与此前记录冲突，已保留原进度，暂不提醒。")
    if key == old:
        return f"未发现新集，{label}。", False
    return f"TVmaze 已记录{label}播出。", True


async def _store(db, task, result, error=None):
    now = ensure_utc()
    stamp = utc_iso(now)
    state = json.loads(task["state_json"])
    items = json.loads(task["items_json"])
    watch = task["kind"] == "watch"
    periodic = bool(task["interval_hours"])
    next_at = utc_iso(now + timedelta(hours=task["interval_hours"])) if periodic else stamp
    notify_key = None
    status = "queued"
    price = task["app_id"] is not None
    if price and not error:
        cents = result["price_cents"]
        target = state["threshold_cents"]
        state.update(price_cents=cents, price_checked_at_utc=result["checked_at_utc"])
        message = f"Steam 中国区现价 {yuan(cents)}，目标价 {yuan(target)}。"
        if cents <= target:
            message += "已达到目标价，停止检查。未购买。"
            status, next_at, notify_key = "completed", None, "target"
        else:
            message += "尚未到价。"
    elif watch and not error:
        try:
            message, changed = _watch_result(state.get("episode"), result)
            state["episode"] = result
            if changed:
                notify_key = f"{result['season']}:{result['number']}"
                items = [{"title": f"第 {result['season']} 季第 {result['number']} 集", "url": result["url"],
                          "summary": "TVmaze 播出时间（UTC） " + result["aired_at_utc"], "checked_at_utc": stamp,
                          "source": "TVmaze", "keyword": "", "disliked": False}]
        except sources.SourceError as exc:
            error = str(exc)
    if error:
        message = error
        if not periodic:
            status, next_at = "failed", None
        else:
            message += " 下次将按设定频率重查。"
    elif periodic and not watch:
        picks = await _choose(db, task, [result])
        if picks:
            items = picks
            message = f"带回了 {len(items)} 条新发现。"
            notify_key = f"round:{task['calls_used']}"
        else:
            message = "这次没有找到可核实的新发现。" + ("下方保留上次结果。" if items else "")
        # Advance past a fully explored page. Reset for sparse topics so new
        # additions on the first page can be picked up on the next round.
        if len(result) < 20:
            state["offset"] = 0
        elif len(picks) < 3:
            state["offset"] = state.get("offset", 0) + 20
    elif not watch:
        batches = state.setdefault("batches", [])
        batches.append(result)
        total = len(json.loads(task["keywords_json"]))
        message = f"已查询 {len(batches)}/{total} 个关键词。"
        if len(batches) == total:
            items = await _choose(db, task, batches)
            message = f"带回了 {len(items)} 条新发现。" if items else "这次没有找到可核实的新发现。"
            status, state, next_at, notify_key = "completed", {}, None, "results"
    if status != "completed" and task["calls_used"] >= task["max_calls"]:
        status, next_at = "exhausted", None
        message = (error or message) + " " + LIMIT
    await db.execute("""UPDATE errands SET status=?,message=?,last_error=?,last_check_at_utc=?,next_check_at_utc=?,
        state_json=?,items_json=?,lease_token=NULL,lease_until=NULL,steps_json=?,updated_at_utc=? WHERE id=?""",
        (status, message, error, stamp, next_at, dump(state), dump(items), steps(task, message, stamp), stamp, task["id"]))
    await sync_concern(db, task, status, next_at, message, stamp, update=bool(notify_key))
    if notify_key:
        # Only generic text can reach the desktop. The original pet opens the private card.
        notice = "你关注的剧集有新进展。" if watch else "我逛完回来了。看看结果吧。"
        if price:
            notice = "你关注的商品有新进展。"
        await _insert_materialized_event(db, user_id=task["user_id"], session_id=task["session_id"],
            source_type="concern" if watch else "pet_initiated", source_ref_id=task["concern_id"] or task["id"],
            dedupe_key=f"errand:{task['id']}:{notify_key}", scheduled_at_utc=now, expires_at_utc=now + timedelta(days=2),
            bubble_text="提醒" if watch else "发现", rendered_message=notice,
            message_context={"kind": "errand", "errand_id": task["id"]}, now_text=stamp)


class ErrandWorker:
    def __init__(self):
        self.task = self.current = None
        self.active_id = None
        self.wake = None
        self.stopping = False

    async def start(self):
        if self.task and not self.task.done():
            return
        self.wake = asyncio.Event()
        self.stopping = False
        self.task = asyncio.create_task(self.run())

    async def stop(self):
        if self.task:
            self.stopping = True
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass
            self.task = self.wake = None

    def notify(self, invalidate=None):
        if invalidate and self.active_id == invalidate and self.current:
            self.current.cancel()
        if self.wake:
            self.wake.set()

    async def claim(self):
        now = ensure_utc()
        stamp = utc_iso(now)
        async with get_db() as db:
            await db.execute("BEGIN IMMEDIATE")
            row = await one(db, """SELECT * FROM errands WHERE (status='queued' AND next_check_at_utc<=?)
                OR (status='running' AND lease_until<=?) ORDER BY next_check_at_utc,id LIMIT 1""", (stamp, stamp))
            if not row:
                return None
            if not await _allowed(db, row):
                await change(db, row, "cancelled")
                await db.commit()
                return None
            if row["calls_used"] >= row["max_calls"]:
                await db.execute("""UPDATE errands SET status='exhausted',message=?,steps_json=?,updated_at_utc=?,
                    lease_token=NULL,lease_until=NULL,next_check_at_utc=NULL WHERE id=?""",
                    (LIMIT, steps(row, LIMIT, stamp), stamp, row["id"]))
                await sync_concern(db, row, "exhausted", None, LIMIT, stamp)
                await db.commit()
                return None
            if row["kind"] == "discover" and row["interval_hours"] and row["last_check_at_utc"]:
                prefs = await one(db, "SELECT quiet_start,quiet_end,timezone FROM proactive_settings WHERE user_id=?",
                                  (row["user_id"],))
                quiet = tuple(prefs) if prefs else ("23:00", "08:00", "Asia/Shanghai")
                if is_quiet_hours(now, *quiet):
                    message = "现在是安静时段，已推迟本次探索。"
                    await db.execute("""UPDATE errands SET status='queued',next_check_at_utc=?,message=?,
                        lease_until=NULL,lease_token=NULL,updated_at_utc=?,steps_json=? WHERE id=?""",
                        (utc_iso(next_quiet_end(now, *quiet)), message, stamp, steps(row, message, stamp), row["id"]))
                    await db.commit()
                    return None
            task = dict(row)
            message = "上次检查中断，已恢复。" if row["status"] == "running" else ""
            if task["app_id"] is not None:
                message += "正在复核 Steam 中国区人民币售价。"
            elif task["kind"] == "watch":
                message += "正在查询 TVmaze 正片播出记录。"
            else:
                index = len(json.loads(row["state_json"]).get("batches", []))
                task["keyword"] = json.loads(row["keywords_json"])[index]
                message += f"正在查询 Bangumi「{task['keyword']}」。"
            task["lease_token"] = uuid.uuid4().hex
            await db.execute("""UPDATE errands SET status='running',message=?,calls_used=calls_used+1,
                lease_token=?,lease_until=?,steps_json=?,updated_at_utc=? WHERE id=?""",
                (message, task["lease_token"], utc_iso(now + timedelta(seconds=45)), steps(row, message, stamp), stamp, row["id"]))
            await db.commit()
            return task

    async def _read(self, task):
        async with get_db() as db:
            if not await one(db, "SELECT 1 FROM errands WHERE id=? AND status='running' AND lease_token=?",
                             (task["id"], task["lease_token"])) or not await _allowed(db, task):
                return None
        if task["app_id"] is not None:
            return await sources.steam_price(task["app_id"])
        if task["kind"] == "watch":
            return await sources.latest_episode(task["show_id"])
        return await sources.discover(task["keyword"], offset=json.loads(task["state_json"]).get("offset", 0))

    async def once(self):
        task = await self.claim()
        if not task:
            return False
        self.active_id = task["id"]
        self.current = asyncio.create_task(self._read(task))
        error = result = None
        try:
            result = await asyncio.shield(self.current)
            if result is None:
                return True
        except asyncio.CancelledError:
            if self.current.cancelled() and not self.stopping:  # paused or revoked
                return True
            self.current.cancel()
            await asyncio.gather(self.current, return_exceptions=True)
            async with get_db() as db:
                await db.execute("UPDATE errands SET lease_until=? WHERE id=? AND lease_token=?",
                                 (utc_iso(), task["id"], task["lease_token"]))
                await db.commit()
            raise
        except sources.SourceError as exc:
            error = str(exc)
        except Exception as exc:
            logger.warning("Errand read failed: %s", type(exc).__name__)
            error = "查询中断，暂时无法核实结果。"
        finally:
            self.current = self.active_id = None
        async with get_db() as db:
            await db.execute("BEGIN IMMEDIATE")
            current = await one(db, "SELECT * FROM errands WHERE id=? AND status='running' AND lease_token=?",
                                (task["id"], task["lease_token"]))
            if current and await _allowed(db, current):
                await _store(db, current, result, error)
                await db.commit()
        return True

    async def run(self):
        while not self.stopping:
            self.wake.clear()
            try:
                if await self.once():
                    continue
            except Exception as exc:
                logger.warning("Errand worker retrying after %s", type(exc).__name__)
            try:
                await asyncio.wait_for(self.wake.wait(), 10)
            except asyncio.TimeoutError:
                pass


errand_worker = ErrandWorker()
