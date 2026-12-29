"""Current-pet view of active memories and an optional, read-only local diary."""
from __future__ import annotations

import re
import uuid
from datetime import date
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from backend.database import get_db
from backend.routers.memories import owned
from backend.services.memory_store import SHARED_FIELDS, memory_store
from backend.services.pet_reminder_service import get_reminder_identity

router = APIRouter(prefix="/api/sessions/{session_id}/life", tags=["life"])

# The diary and invitations are local projections. They never create a model
# prompt, duplicate a fact, or write an inferred preference into the profile.
_PERSONAS = {
    "hot_dog": ("散步", "汪！如果现在出门散步，你想带我去哪儿？", "汪！我把我们相处的时间记下来啦。"),
    "cold_cat": ("窗边观察", "窗边的位置留给你一半。今天看到了什么？", "嗯，这一天值得记一笔。"),
    "mouse": ("小零食", "鼠鼠想聊点好吃的……你最想分享哪种零食？", "鼠鼠把这一天收进小口袋啦。"),
    "custom": ("生活小事", "想和我分享一件今天的小事吗？", "我记下了我们一起度过的时间。"),
}


def _category(item):
    predicate = item["predicate"]
    if predicate in ("interest", "avoidance", "support_preference") or item["kind"] == "preference":
        return "likes"
    if predicate in ("wish", "goal", "wishlist") or re.search(r"愿望|梦想|一直想|希望有一天", item["value"]):
        return "wishes"
    if predicate in ("person", "relationship", "important_person", "family", "friend"):
        return "people"
    if item["kind"] == "ongoing" or predicate == "ongoing_topic":
        return "ongoing"
    if item["kind"] in ("episode", "legacy_episode") or predicate == "experience":
        return "memories"
    return "profile"


class NewMemory(BaseModel):
    subject: Literal["interest", "avoidance", "wish", "ongoing_topic", "person", "experience"]
    value: str = Field(min_length=1, max_length=1000)


@router.post("/memories")
async def add_memory(session_id: str, body: NewMemory, request: Request):
    """A user-authored record starts private. Sharing uses the existing scope checks."""
    identity = await owned(session_id, request)
    value = body.value.strip()
    if not value:
        raise HTTPException(422, "请先填写内容")
    kind = {"interest": "preference", "avoidance": "preference", "wish": "ongoing",
            "ongoing_topic": "ongoing", "person": "fact", "experience": "episode"}[body.subject]
    mid = await memory_store.write(
        identity, {"kind": kind, "predicate": body.subject, "value": value, "scope": "pet",
                   "sensitivity": "low" if body.subject in SHARED_FIELDS else "high"},
        source_id="manual:" + str(uuid.uuid4()), source_type="manual", manual=True,
    )
    if not mid:
        raise HTTPException(409, "这条内容受已有的隐私设置保护，未添加。")
    return {"memory_id": mid}


@router.get("/sources/{memory_id}")
async def sources(session_id: str, memory_id: str, request: Request):
    identity = await owned(session_id, request)
    excluded = await memory_store.exclusions(identity)
    try:
        item = await memory_store.get(identity, memory_id)
    except KeyError:
        raise HTTPException(404, "找不到这条记忆")
    if item["status"] != "active" or memory_store.redacted(item["content"], "", excluded) != item["content"]:
        raise HTTPException(404, "这条记忆已失效")
    result = []
    for source in item["sources"]:
        if source["session_id"] != session_id:
            # A shared fact does not grant access to another pet's conversation.
            result.append({"type": "shared" if item["scope"] == "user" else "prior", "evidence": ""})
            continue
        evidence = source["evidence"]
        if memory_store.redacted(evidence, source["source_id"], excluded) != evidence:
            continue
        result.append({"type": source["source_type"], "evidence": evidence,
                       "at": source["source_created_at"] or item["observed_at"]})
    return {"sources": result}


async def _diary(db, identity, voice):
    """Use only actual completed exchanges and visits explicitly kept as memories."""
    excluded = await memory_store.exclusions(identity)
    args = {"sid": identity["session_id"], "uid": identity["user_id"], "pet": identity["pet_key"]}
    chats = await (await db.execute(
        """WITH turns AS (
               SELECT m.message_id, m.role, m.created_at, m.content, o.seq,
                      LEAD(m.role) OVER (ORDER BY o.seq) AS next_role,
                      LEAD(m.is_proactive) OVER (ORDER BY o.seq) AS proactive
               FROM messages m JOIN memory_message_order o USING(message_id)
               WHERE m.session_id=:sid
           )
           SELECT message_id, created_at, content FROM turns t
           WHERE role='user' AND next_role='assistant' AND proactive=0 AND message_id NOT LIKE 'local:%'
             AND NOT EXISTS (
               SELECT 1 FROM diary_exclusions d WHERE d.session_id=:sid AND d.source_id=t.message_id)
             AND NOT EXISTS (
               SELECT 1 FROM memory_sources s JOIN memory_entries e USING(memory_id)
               WHERE s.source_id=t.message_id AND
                    (e.status!='active' OR e.user_id!=:uid OR (e.scope='pet' AND e.pet_key!=:pet)))
           ORDER BY seq DESC LIMIT 60""", args,
    )).fetchall()
    events = []
    for row in chats:
        if memory_store.redacted(row["content"], row["message_id"], excluded) == row["content"]:
            events.append({"id": row["message_id"], "type": "chat", "at": row["created_at"], "evidence": row["content"][:120]})
    visits = await (await db.execute(
        """SELECT v.visit_id, v.ended_at, e.content, COUNT(DISTINCT m.msg_id) AS turns
           FROM pet_visits v JOIN pet_visit_messages m USING(visit_id)
           JOIN memory_sources s ON s.source_type='visit' AND s.source_id='visit:' || v.visit_id
           JOIN memory_entries e ON e.memory_id=s.memory_id
           WHERE v.initiator_user_id=:uid AND (v.host_session_id=:sid OR v.guest_session_id=:sid)
             AND v.status='ended' AND v.ended_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM diary_exclusions d WHERE d.session_id=:sid
                             AND d.source_id='visit:' || v.visit_id)
             AND s.session_id=:sid AND e.user_id=:uid AND e.scope='pet' AND e.pet_key=:pet AND e.status='active'
           GROUP BY v.visit_id,e.memory_id ORDER BY v.ended_at DESC LIMIT 30""", args,
    )).fetchall()
    for row in visits:
        if memory_store.redacted(row["content"], "visit:" + row["visit_id"], excluded) == row["content"]:
            events.append({"id": "visit:" + row["visit_id"], "type": "visit", "at": row["ended_at"],
                           "evidence": f"串门结束，共有 {row['turns']} 条发言。"})
    grouped = {}
    for event in sorted(events, key=lambda e: e["at"], reverse=True):
        grouped.setdefault(event["at"][:10], []).append(event)
    diary = []
    for day, evidence in grouped.items():
        chats = sum(e["type"] == "chat" for e in evidence)
        visits = len(evidence) - chats
        facts = []
        if chats:
            facts.append(f"我们聊了 {chats} 轮")
        if visits:
            facts.append(f"我参加了 {visits} 次串门")
        diary.append({"date": day, "text": voice + "，".join(facts) + "。", "sources": evidence})
    return diary[:7]


class RemoveDiary(BaseModel):
    day: date
    source_ids: list[str] = Field(min_length=1, max_length=90)


@router.post("/diary/remove")
async def remove_diary(session_id: str, body: RemoveDiary, request: Request):
    identity = await owned(session_id, request)
    async with get_db() as db:
        await db.execute("BEGIN IMMEDIATE")
        diary = await _diary(db, identity, "")
        visible = {s["id"] for row in diary if row["date"] == body.day.isoformat() for s in row["sources"]}
        selected = set(body.source_ids)
        if not selected.issubset(visible):
            raise HTTPException(409, "日记已变化，请刷新后再试。")
        await db.executemany("INSERT OR IGNORE INTO diary_exclusions(session_id,source_id) VALUES (?,?)",
                             [(session_id, source_id) for source_id in selected])
        await db.commit()
    return {"removed": len(selected)}


@router.get("")
async def life(session_id: str, request: Request, diary: bool = False,
               before: Optional[int] = Query(None, ge=1)):
    identity = await owned(session_id, request)
    records = await memory_store.list(identity, before=before, limit=80)
    items = []
    for item in records["items"]:
        record = {key: item[key] for key in ("memory_id", "content", "value", "predicate", "scope", "valid_from")}
        record["category"] = _category(item)
        record["shareable"] = item["predicate"] in SHARED_FIELDS and item["sensitivity"] == "low"
        items.append(record)
    result = {"items": items, "next_cursor": records["next_cursor"]}
    if before is not None:
        return result
    async with get_db() as db:
        name, _ = await get_reminder_identity(db, identity)
        topic, invitation, voice = _PERSONAS[identity["pet_type"]]
        if identity["pet_type"] == "custom":
            voice = f"{name}的小记。"
        result["pet"] = {"name": name, "topic": topic, "invitation": invitation}
        result["diary"] = await _diary(db, identity, voice) if diary else []
    return result
