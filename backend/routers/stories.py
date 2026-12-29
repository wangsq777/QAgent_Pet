"""A local, deterministic branching story. Only role and decisions are persisted."""
from __future__ import annotations

import json
import uuid
from contextlib import asynccontextmanager
from typing import NamedTuple

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from backend.database import get_db
from backend.services.time_service import utc_iso

router = APIRouter(prefix="/api/stories", tags=["stories"])

# Keep published scene IDs stable so old branches remain playable.
STORY_ID = "tide-post-1"
ROLES = {
    "keeper": {"name": "守灯人 · 青禾", "detail": "读得懂灯语，今晚轮到你守塔。"},
    "builder": {"name": "修船匠 · 阿渡", "detail": "听得懂船板的响声，手边总有一把扳手。"},
}


class Scene(NamedTuple):
    title: str
    text: str
    choices: dict[str, str]


SCENES = {
    "keeper": Scene(
        "雾里的回信",
        "你擦完最后一块灯镜，雾里忽然闪了三长两短。那是邮船靠岸的信号。可自从堤桥通车，岛上已经十年没来过邮船了。\n"
        "你把手放上灯闸。对面又闪了一句很慢的灯语。\n「有一封信，等你签收。」",
        {"beam": "用灯语问它，寄信人是谁", "pier": "提起煤油灯，去旧码头等船"},
    ),
    "builder": Scene(
        "船底的敲门声",
        "你正在给一条旧邮船补漆。船早就架上了岸，船底却传来一阵急促的敲门声。\n"
        "你敲了两下扳手。船舱里咔哒一响，落出一张十年前的取件单。取件人那一栏，是你小时候歪歪扭扭的签名。",
        {"hull": "沿着敲击声拆开船底的夹层", "pier": "带着取件单，去旧码头等船"},
    ),
    "beam": Scene(
        "一双很小的手",
        "雾里亮起一方小窗。有人踮着脚，拿手电筒一笔一画地写出你的名字。写到「禾」字，最后一捺又拐错了方向。\n"
        "你认得那个错字。小时候你总这样写。窗下有座红邮筒，邮筒后面，海上排着一串小小的灯。",
        {"letter": "向红邮筒打出签收的灯语", "fleet": "把塔灯转向海面，照亮那串小灯"},
    ),
    "hull": Scene(
        "一只铁皮鲸",
        "夹层里躺着一只生锈的铁皮鲸，肚子上有个信封形状的盖子。这是你学会焊东西那年做的第一件玩具。\n"
        "你上紧发条。它朝海面唱了一声，海上竟有几十个小小的声音应了它。",
        {"letter": "打开铁皮鲸肚子上的信封盖", "fleet": "再拧一圈发条，听听谁在应答"},
    ),
    "pier": Scene(
        "末班邮船",
        "旧码头停着一条折纸船，大得能装下整座屋子。船头趴着一只橘猫，前爪压着一本投递簿。\n"
        "「可以领信，也可以帮我跑最后一趟。」它腾出一只爪子，指向身后挤得满满的邮包。",
        {"letter": "在投递簿上签名，领自己的信", "fleet": "跳上纸船，帮它送最后一趟"},
    ),
    "letter": Scene(
        "给长大后的我",
        "信纸上只写了两行。\n「今天又没等到鲸。长大后的你见过了吗？要是还没有，今晚再去一次吧。记得带上热牛奶。」\n"
        "信封里抖落一张画，画里两个人并肩坐在防波堤上。第二个人的脸还没画。",
        {"dawn": "带两杯热牛奶，去画里的防波堤", "reply": "给小时候的自己写一封回信"},
    ),
    "fleet": Scene(
        "全岛的愿望",
        "雾散开一点，数不清的纸船漂在水面上。每条船都装着一封小孩子写给自己的信，寄送日期都是今晚。\n"
        "潮水就要转向。你能让这些船顺着潮沟漂到各家窗下，也能把大家叫到海边，来一场露天的拆信会。",
        {"windows": "打开潮闸，让信悄悄回家", "festival": "摇响码头上那口铜钟"},
    ),
    "dawn": Scene(
        "两杯牛奶",
        "天快亮时，身边的石头上多了一双沾着泥的小鞋。一只小手捧走了第二杯牛奶。\n"
        "远处的海水鼓起一道圆弧。你们都忘了眨眼。等鲸尾沉回海里，杯底还剩一小圈温热的奶泡。", {}),
    "reply": Scene(
        "迟到十年的邮票",
        "你在回信里写，「还没有。不过我找到一个愿意陪你一直等的人了。」落款是今天的你。\n"
        "信刚投出去，画上就多了一张笑脸。你把画贴在门背，旁边挂上两只出门看海的小板凳。", {}),
    "windows": Scene(
        "窗台上的小船",
        "清晨，面包店重新烤起了鲸鱼形状的甜面包。总是穿灰衣服的钟表匠，今天戴了一顶红得发亮的海盗帽。\n"
        "没有人说起昨夜的信。你摸了摸口袋，里面有一张纸条。「下次涨潮，换我们帮你送。」", {}),
    "festival": Scene(
        "海风拆信会",
        "铜钟响过三遍，睡眼惺忪的大人们披着外套来了。有人当场翻了一个不太成功的跟头，有人唱完了小时候只敢哼第一句的歌。\n"
        "唱到最后一段，远海传来低低的和声。有人说是雾笛。你听得很清楚，那是一头鲸。", {}),
}


class Start(BaseModel):
    role_id: str = Field(min_length=1, max_length=32)


class Choice(BaseModel):
    revision: int = Field(ge=0)
    choice_id: str = Field(min_length=1, max_length=32)


class Fork(BaseModel):
    step: int = Field(ge=0)


@asynccontextmanager
async def _storage():
    async with get_db() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS story_saves (
                save_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, story_id TEXT NOT NULL,
                role_id TEXT NOT NULL, decisions TEXT NOT NULL, updated_at_utc TEXT NOT NULL
            )
        """)
        await db.execute("""CREATE INDEX IF NOT EXISTS idx_story_saves_user
                            ON story_saves(user_id, story_id, updated_at_utc DESC)""")
        yield db


def _view(row):
    node = row["role_id"]
    history = []
    for target in json.loads(row["decisions"]):
        scene = SCENES[node]
        history.append({"title": scene.title, "label": scene.choices[target]})
        node = target
    scene = SCENES[node]
    return {
        "save_id": row["save_id"], "role_id": row["role_id"], "updated_at_utc": row["updated_at_utc"],
        "revision": len(history), "history": history, "title": scene.title, "text": scene.text,
        "choices": [{"choice_id": key, "label": label} for key, label in scene.choices.items()],
    }


async def _load(db, owner, save_id):
    cursor = await db.execute("SELECT * FROM story_saves WHERE save_id=? AND user_id=? AND story_id=?",
                              (save_id, owner, STORY_ID))
    row = await cursor.fetchone()
    if not row:
        raise HTTPException(404, "找不到这个存档")
    return row


async def _insert(db, owner, role_id, path):
    save_id = uuid.uuid4().hex
    await db.execute("""INSERT INTO story_saves(save_id,user_id,story_id,role_id,decisions,updated_at_utc)
                        VALUES(?,?,?,?,?,?)""",
                     (save_id, owner, STORY_ID, role_id, json.dumps(path), utc_iso()))
    await db.commit()
    return _view(await _load(db, owner, save_id))


@router.get("")
async def library(request: Request):
    async with _storage() as db:
        cursor = await db.execute("""SELECT * FROM story_saves WHERE user_id=? AND story_id=?
                                     ORDER BY updated_at_utc DESC, rowid DESC""",
                                  (request.state.user_id, STORY_ID))
        return {"roles": ROLES, "saves": [_view(row) for row in await cursor.fetchall()]}


@router.post("")
async def start(body: Start, request: Request):
    if body.role_id not in ROLES:
        raise HTTPException(422, "请选择故事中的角色")
    async with _storage() as db:
        return await _insert(db, request.state.user_id, body.role_id, [])


@router.post("/{save_id}/choices")
async def choose(save_id: str, body: Choice, request: Request):
    owner = request.state.user_id
    async with _storage() as db:
        row = await _load(db, owner, save_id)
        path = json.loads(row["decisions"])
        conflict = "另一个窗口已经更新了存档，请重新载入"
        if body.revision != len(path):
            raise HTTPException(409, conflict)
        node = path[-1] if path else row["role_id"]
        if body.choice_id not in SCENES[node].choices:
            raise HTTPException(422, "当前情节没有这个选项")
        path.append(body.choice_id)
        # Only append to the exact path the user saw. A stale window cannot
        # overwrite a later decision or silently create a second branch.
        result = await db.execute(
            """UPDATE story_saves SET decisions=?, updated_at_utc=?
               WHERE save_id=? AND user_id=? AND story_id=? AND decisions=?""",
            (json.dumps(path), utc_iso(), save_id, owner, STORY_ID, row["decisions"]),
        )
        if result.rowcount != 1:
            raise HTTPException(409, conflict)
        await db.commit()
        return _view(await _load(db, owner, save_id))


@router.post("/{save_id}/fork")
async def fork(save_id: str, body: Fork, request: Request):
    owner = request.state.user_id
    async with _storage() as db:
        row = await _load(db, owner, save_id)
        path = json.loads(row["decisions"])
        if body.step >= len(path):
            raise HTTPException(422, "请选择一条已有决定")
        return await _insert(db, owner, row["role_id"], path[:body.step])
