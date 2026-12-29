"""Session-owned errands. All mutations below run inside the caller's transaction."""
from __future__ import annotations

import json
import re
import secrets
import uuid
from datetime import timedelta

from fastapi import HTTPException

from .memory_store import memory_store
from .time_service import ensure_utc, utc_iso

WATCH_BUDGET = 360


def yuan(cents):
    return f"¥{cents // 100}.{cents % 100:02d}"


def dump(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def public(row):
    task = dict(row)
    if task["app_id"] is not None:
        state = json.loads(task["state_json"])
        task.update(kind="price", currency="CNY", threshold_cents=state["threshold_cents"],
                    price_cents=state["price_cents"], price_checked_at_utc=state["price_checked_at_utc"])
    for key in ("keywords", "items", "steps"):
        task[key] = json.loads(task.pop(key + "_json"))
    for key in ("user_id", "request_id", "lease_token", "lease_until", "state_json", "interest_id"):
        task.pop(key)
    return task


def steps(task, message: str, now: str):
    # Bound ongoing history but retain the original consent record.
    history = json.loads(task["steps_json"])
    return dump(history[:1] + history[1:][-28:] + [{"at_utc": now, "message": message}])


async def one(db, sql, params):
    return await (await db.execute(sql, params)).fetchone()


async def owned(db, user, session, task_id):
    row = await one(db, """SELECT e.* FROM errands e JOIN pet_sessions p USING(user_id,session_id)
        WHERE e.user_id=? AND e.session_id=? AND e.id=?""", (user, session, task_id))
    if not row:
        raise HTTPException(404, "找不到这项委托。")
    return row


async def save_choices(db, user, session, shows):
    """Bind each confirmation to a specific returned title, session and short expiry."""
    now = ensure_utc()
    await db.execute("DELETE FROM errand_choices WHERE expires_at_utc <= ?", (utc_iso(now),))
    for show in shows:
        token = secrets.token_urlsafe(24)
        await db.execute("INSERT INTO errand_choices(token,user_id,session_id,show_json,expires_at_utc) VALUES(?,?,?,?,?)",
                         (token, user, session, dump(show), utc_iso(now + timedelta(minutes=30))))
        show["token"] = token
    return shows


async def _coalesce(db, task, request_id):
    await db.execute("""INSERT INTO errand_request_aliases(user_id,session_id,request_id,errand_id)
        VALUES(?,?,?,?)""", (task["user_id"], task["session_id"], request_id, task["id"]))
    return public(task)


async def _interest(db, user, session, keyword):
    # The client supplies the chosen word, never a memory id or another pet's scope.
    identity = await memory_store.identity(session, user)
    clause, params = memory_store.access(identity)
    excluded = await memory_store.exclusions(identity)
    rows = await (await db.execute(f"""SELECT memory_id,content,value FROM memory_entries WHERE {clause}
        AND predicate='interest' AND status='active' ORDER BY observed_seq,updated_at""", params)).fetchall()
    for row in rows:
        if memory_store.redacted(row["content"], "", excluded) != row["content"]:
            continue
        if keyword in [part.strip() for part in re.split(r"[,，、]", row["value"])]:
            return row["memory_id"]
    raise HTTPException(409, "这项兴趣已变更，请重新选择。")


async def revoke_invalid_interests(db, user):
    """Remove derived data and pending deliveries in the memory edit transaction."""
    from .memory_schema import pet_key
    rows = await (await db.execute("""SELECT e.*,p.pet_type,p.custom_pet_id,m.scope,m.pet_key AS owner,
            m.status AS memory_status FROM errands e LEFT JOIN pet_sessions p USING(session_id,user_id)
            LEFT JOIN memory_entries m ON m.memory_id=e.interest_id AND m.user_id=e.user_id
            WHERE e.user_id=? AND e.interest_id IS NOT NULL""", (user,))).fetchall()
    for row in rows:
        if row["memory_status"] == "active" and (row["scope"] == "user" or row["owner"] == pet_key(dict(row))):
            continue
        await change(db, row, "cancelled")
        await db.execute("DELETE FROM errand_seen WHERE errand_id=?", (row["id"],))
        await db.execute("""UPDATE errands SET interest_id=NULL,keywords_json='[]',title='已停止的探索',
            message='原兴趣已变更，探索已停止。',items_json='[]',steps_json='[]',state_json='{}',
            last_error=NULL WHERE id=?""", (row["id"],))


async def enqueue(db, user, session, request_id, *, keywords=None, token=None, interval=None, budget=None,
                  threshold=None, from_interest=False):
    prior = await one(db, "SELECT * FROM errands WHERE user_id=? AND session_id=? AND request_id=?",
                      (user, session, request_id))
    if not prior:
        prior = await one(db, """SELECT e.* FROM errands e JOIN errand_request_aliases a
            ON e.id=a.errand_id AND e.user_id=a.user_id AND e.session_id=a.session_id
            WHERE a.user_id=? AND a.session_id=? AND a.request_id=?""", (user, session, request_id))
    kind = "watch" if token else "discover"
    if prior:
        if (prior["kind"] != kind or (keywords and keywords != json.loads(prior["keywords_json"]))
                or (prior["app_id"] is None) != (threshold is None)
                or (threshold is not None and json.loads(prior["state_json"])["threshold_cents"] != threshold)):
            raise HTTPException(409, "委托编号已使用，请重新确认。")
        return public(prior)
    now = utc_iso()
    task_id = str(uuid.uuid4())
    concern_id = show_id = app_id = interest_id = None
    state = {}
    if token:
        choice = await one(db, """SELECT show_json FROM errand_choices
            WHERE token=? AND user_id=? AND session_id=? AND expires_at_utc>?""", (token, user, session, now))
        if not choice:
            raise HTTPException(409, "确认已失效，请重新查询并选择。")
        selected = json.loads(choice["show_json"])
        title, source, url = selected["title"], selected["source"], selected["url"]
        if source != ("Steam" if threshold is not None else "TVmaze"):
            raise HTTPException(409, "查询来源与委托不匹配，请重新确认。")
        if threshold is not None:
            app_id = selected["id"]
            state = {"threshold_cents": threshold, "price_cents": selected["price_cents"],
                     "price_checked_at_utc": selected["checked_at_utc"]}
            message = (f"已确认 Steam 中国区到价提醒，目标 {yuan(threshold)}，"
                       f"每 {interval} 小时复核一次，最多 {budget} 次。到价后停止，绝不自动购买。")
        else:
            show_id = selected["id"]
            budget = WATCH_BUDGET
            message = f"已确认 TVmaze《{title}》，每 {interval} 小时检查一次。首次检查只记录进度。"
        duplicate = await one(db, """SELECT * FROM errands WHERE user_id=? AND session_id=? AND (show_id=? OR app_id=?)
            AND status IN ('queued','running','paused','failed')""", (user, session, show_id, app_id))
        if duplicate:
            if app_id and json.loads(duplicate["state_json"])["threshold_cents"] != threshold:
                raise HTTPException(409, "已有不同目标价的委托，请在原委托中修改目标价。")
            return await _coalesce(db, duplicate, request_id)
        concern_id = str(uuid.uuid4())
        # A generic concern follow-up would notify even when nothing changed.
        # Instead only the worker materializes an event for a verified new episode.
        await db.execute("""INSERT INTO concern_items(concern_id,user_id,session_id,kind,subject,summary,
            consent_state,status,next_followup_at_utc,max_followups,created_at_utc,updated_at_utc)
            VALUES(?,?,?,'future_event',?,?,'confirmed','active',?,?,?,?)""",
            (concern_id, user, session, title, message, now, budget, now, now))
    else:
        if from_interest:
            interest_id = await _interest(db, user, session, keywords[0])
        duplicate = await one(db, """SELECT * FROM errands WHERE user_id=? AND session_id=? AND kind='discover'
            AND keywords_json=? AND (interval_hours IS NULL) = (? IS NULL)
            AND (status IN ('queued','running') OR (interval_hours IS NOT NULL AND status='paused'))""",
            (user, session, dump(keywords), interval))
        if duplicate:
            return await _coalesce(db, duplicate, request_id)
        title, source, url = "去逛逛 · " + "、".join(keywords), "Bangumi", "https://bgm.tv/"
        message = "已同意仅将所选关键词发送到 Bangumi，等待出发。"
        if interval:
            message = f"已同意每 {interval} 小时将此关键词发给 Bangumi，最多检查 {budget} 次。"
        else:
            budget = 2 * len(keywords)
    await db.execute("""INSERT INTO errands(id,user_id,session_id,request_id,kind,title,source,source_url,
        keywords_json,show_id,concern_id,interval_hours,status,message,max_calls,steps_json,
        next_check_at_utc,created_at_utc,updated_at_utc,app_id,state_json,interest_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?)""",
        (task_id, user, session, request_id, kind, title, source, url, dump(keywords or []), show_id, concern_id,
         interval, message, budget, dump([{"at_utc": now, "message": message}]), now, now, now, app_id, dump(state), interest_id))
    return public(await owned(db, user, session, task_id))


async def sync_concern(db, task, status, next_at, message, now, *, update=False):
    if not task["concern_id"]:
        return
    state = {"paused": "snoozed", "failed": "snoozed", "cancelled": "dismissed", "exhausted": "expired",
             "completed": "resolved"}
    await db.execute("""UPDATE concern_items SET status=?,consent_state=?,next_followup_at_utc=?,
        summary=?,updated_at_utc=?,followup_count=followup_count+?
        WHERE concern_id=? AND user_id=? AND session_id=?""",
        (state.get(status, "active"), "denied" if status == "cancelled" else "confirmed", next_at,
         message[:500], now, int(update), task["concern_id"], task["user_id"], task["session_id"]))


async def change(db, task, status=None, interval=None, threshold=None):
    old = task["status"]
    if interval is not None and task["kind"] == "discover":
        if task["interval_hours"] is None or interval not in (24, 48, 168):
            raise HTTPException(422, "仅定期探索可调整为每 24、48 或 168 小时一次。")
    if status == old and interval in (None, task["interval_hours"]):
        return public(task)
    if old in ("completed", "cancelled", "exhausted") and status != "cancelled":
        raise HTTPException(409, "该委托已结束，请重新创建。")
    if (status == "queued" and old not in ("paused", "failed")) or (status == "paused" and old not in ("running", "queued")):
        raise HTTPException(409, "委托状态已变化，请刷新。")
    now = ensure_utc()
    stamp = utc_iso(now)
    hours = interval or task["interval_hours"]
    if threshold is not None:
        if task["app_id"] is None:
            raise HTTPException(422, "只有降价委托可以设置目标价。")
        state = json.loads(task["state_json"])
        state["threshold_cents"] = threshold
        await db.execute("UPDATE errands SET state_json=? WHERE id=?", (dump(state), task["id"]))
        # A request racing this edit loses its lease. Only the new target can fire.
        status = "paused" if old == "paused" else "queued"
        next_at = stamp
        message = f"目标价已改为 {yuan(threshold)}。" + ("仍在暂停。" if status == "paused" else "等待复核。")
    elif not status:
        if old not in ("queued", "paused", "running"):
            raise HTTPException(409, "请先恢复委托。")
        status = "queued" if old == "running" else old
        message = f"已调整为每 {hours} 小时检查一次。"
        next_at = utc_iso(now + timedelta(hours=hours)) if task["last_check_at_utc"] else stamp
    else:
        message = {"queued": "已恢复，等待检查。", "paused": "已暂停。", "cancelled": "已结束，不再检查或提醒。"}[status]
        next_at = stamp
    if status == "queued" and task["calls_used"] >= task["max_calls"]:
        status, message = "exhausted", "已达到联网次数上限，请重新确认委托。"
    if status != "queued":
        next_at = None
    await db.execute("""UPDATE errands SET status=?,message=?,interval_hours=?,next_check_at_utc=?,
        lease_token=NULL,lease_until=NULL,steps_json=?,updated_at_utc=? WHERE id=?""",
        (status, message, hours, next_at, steps(task, message, stamp), stamp, task["id"]))
    await sync_concern(db, task, status, next_at, message, stamp)
    if status in ("cancelled", "paused"):
        await db.execute("""UPDATE proactive_events SET status='cancelled',claim_token=NULL,claim_expires_at_utc=NULL,
            updated_at_utc=? WHERE user_id=? AND session_id=? AND source_ref_id=?
            AND status IN ('pending','claimed','snoozed','delivered','opened')""",
            (stamp, task["user_id"], task["session_id"], task["concern_id"] or task["id"]))
    # A worker can also revoke this job after its pet session was removed.
    return public(await one(db, "SELECT * FROM errands WHERE id=?", (task["id"],)))


async def dislike(db, task, url):
    if task["kind"] != "discover":
        raise HTTPException(422, "只有发现卡可以标记不感兴趣。")
    items = json.loads(task["items_json"])
    item = next((item for item in items if item["url"] == url), None)
    if not item:
        raise HTTPException(404, "这项委托没有该发现。")
    if not item["disliked"]:
        item["disliked"] = True
        now = utc_iso()
        await db.execute("UPDATE errand_seen SET disliked=1 WHERE errand_id=? AND url=?", (task["id"], url))
        await db.execute("UPDATE errands SET items_json=?,updated_at_utc=?,steps_json=? WHERE id=?",
                         (dump(items), now, steps(task, "已隐藏该条目，下次会减少同类推荐。", now), task["id"]))
    return public(await owned(db, task["user_id"], task["session_id"], task["id"]))
