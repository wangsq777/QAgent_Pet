"""Build local, editable proposals. Only the confirmed form can enqueue network work."""
from __future__ import annotations

import re
from typing import Optional

from .memory_store import memory_store

_DISCOVER = re.compile(
    r"^(?:请|你|麻烦你|那你|给我|帮我|替我|能不能|可以|自己|现在|先|再|出去|去|上网|到网上|，|,|\s)*"
    r"(?:逛一逛|逛逛|探索一下|探索|看看有(?:没)?什么(?:好玩|有趣|新鲜)|看看有没有(?:好玩|有趣|新鲜)|"
    r"(?:找找|找点|找一些|搜搜|搜一下|看看)(?:今天|最近|这周)?(?:有什么|有没有|有啥)?(?:好玩|好看|有趣|新鲜|乐子))"
)
_TRACK = re.compile(r"(?:更新|上新|出新[集番]|开播).{0,10}(?:告诉我|提醒我|叫我|通知我|喊我|跟我说)|"
                    r"(?:提醒我|通知我|帮我(?:关注|追踪|盯)).{0,35}(?:更新|上新|开播)|^(?:我要|帮我)?追剧[！!。]?$")
_LIST = re.compile(r"^(?:帮我|我想|查看|看看|打开|我的|你在|最近|今天|你|都|还|在|\s)*(?:惦记(?:的事|着什么|什么)|委托(?:列表|进度)?|探索结果|发现和委托|任务进度)[呀吗呢？?！!。]*$")


async def detect_errand(db, session: dict, message: str) -> Optional[dict]:
    text = message.strip()
    if _LIST.fullmatch(text):
        return {"reply": "这是我为你保留的发现和委托。", "action": {"type": "inbox"}}
    if re.search(r"别再|不想|不要|取消|停止|不用|别去|别帮", text):
        return None
    if re.search(r"(?:盯|关注|跟踪|监控).*(?:价格|降价)|(?:价格|降价).*(?:告诉我|提醒我|通知我)", text):
        return {"reply": "我可以帮你关注 Steam 中国区游戏本体的价格。", "action": {"type": "price"}}
    if re.search(r"(?:生日礼物|生日选礼|周末去哪|周末出游|周末计划)", text):
        return {"reply": "可以在本地比较备选方案，选好后再设置提醒。", "action": {"type": "planner"}}
    if re.search(r"^(?:帮我)?(?:梳理事件|整理时间线|事件时间线|核对事件|吃瓜助手)", text):
        return {"reply": "打开时间线，先核对材料和来源。", "action": {"type": "briefing"}}
    if _TRACK.search(text):
        # Do not infer a title from arbitrary earlier chat or send a whole sentence.
        named = re.search(r"[《「【](.{1,80}?)[》」】]", text)
        return {"reply": "先确认剧名和检查频率，有新集数时我再叫你。",
                "action": {"type": "track", "title": named.group(1) if named else ""}}
    if not _DISCOVER.search(text):
        return None
    identity = await memory_store.identity(session["session_id"], session["user_id"])
    interests = (await memory_store.profile(identity)).get("interests") or ""
    topics = [s.strip() for s in re.split(r"[,，、]", interests) if 1 < len(s.strip()) <= 32]
    action = {"type": "discover", "topics": list(dict.fromkeys(topics))[:4]}
    favorite = {"hot_dog": "冒险", "cold_cat": "推理", "mouse": "美食"}.get(session.get("pet_type"))
    if favorite:
        action["pet_topic"] = favorite
    return {"reply": "选一个感兴趣的话题，我去找几条值得看的内容。", "action": action}
