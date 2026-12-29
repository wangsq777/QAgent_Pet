"""Explicitly consented, read-only background errands for one pet session."""
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, field_validator, model_validator
from slowapi import Limiter
from slowapi.util import get_remote_address

from backend.database import get_db
from backend.services import errand_service as service, errand_sources as sources
from backend.services.errand_worker import errand_worker
from .concerns import _owned

router = APIRouter(prefix="/api/sessions/{session_id}/errands", tags=["errands"])
limiter = Limiter(key_func=get_remote_address)
Keyword = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40, pattern=r"^[^\p{C}]+$")]
Hours = Annotated[int, Field(strict=True, ge=1, le=168)]


class Consent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    consent: StrictBool

    @field_validator("consent")
    @classmethod
    def confirmed(cls, value):
        if not value:
            raise ValueError("请先确认联网范围。")
        return value


class Start(Consent):
    request_id: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")


class Discover(Start):
    from_interest: StrictBool = False
    keywords: list[Keyword] = Field(min_length=1, max_length=3)
    interval_hours: Optional[Literal[24, 48, 168]] = None
    max_calls: Optional[Literal[7, 14, 30]] = None

    @model_validator(mode="after")
    def schedule(self):
        if (self.interval_hours is None) != (self.max_calls is None):
            raise ValueError("定期探索请同时确认频率和次数上限。")
        if self.from_interest and len(self.keywords) != 1:
            raise ValueError("每次只能选择一项已保存的兴趣。")
        if self.interval_hours and len(self.keywords) != 1:
            raise ValueError("每个定期探索仅支持一个关键词。")
        return self


class Search(Consent):
    title: str = Field(min_length=1, max_length=80, pattern=r"^[^\p{C}]+$")

    @field_validator("title")
    @classmethod
    def title_not_empty(cls, value):
        if not value.strip():
            raise ValueError("请填写剧名。")
        return value.strip()


class Watch(Start):
    token: str = Field(min_length=1, max_length=128)
    interval_hours: Hours


class PriceLookup(Consent):
    app_id: int = Field(strict=True, ge=1, le=2147483647)


class PriceWatch(Watch):
    threshold_cents: int = Field(strict=True, ge=1, le=99999999)
    max_calls: Literal[7, 14, 30]


class Update(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Optional[Literal["queued", "paused", "cancelled"]] = None
    interval_hours: Optional[Hours] = None
    threshold_cents: Optional[int] = Field(default=None, strict=True, ge=1, le=99999999)

    @model_validator(mode="after")
    def validate_change(self):
        if self.threshold_cents is not None and len(self.model_fields_set) != 1:
            raise ValueError("请单独修改目标价。")
        if not self.model_fields_set or any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("请提供有效的状态或频率。")
        return self


class Feedback(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(max_length=120, pattern=r"^https://bgm\.tv/subject/[0-9]+$")


@router.get("")
async def list_errands(session_id: str, request: Request):
    user = request.state.user_id
    async with get_db() as db:
        await _owned(db, session_id, user)
        rows = await (await db.execute("""SELECT * FROM errands WHERE user_id=? AND session_id=?
            ORDER BY status IN ('running','queued','paused','failed') DESC,updated_at_utc DESC""",
            (user, session_id))).fetchall()
        return {"errands": [service.public(row) for row in rows]}


@router.get("/{task_id}")
async def get_errand(session_id: str, task_id: str, request: Request):
    async with get_db() as db:
        return service.public(await service.owned(db, request.state.user_id, session_id, task_id))


@router.post("/shows/search")
@limiter.limit("12/minute")
async def search_shows(session_id: str, body: Search, request: Request):
    user = request.state.user_id
    async with get_db() as db:
        await _owned(db, session_id, user)
        try:
            shows = await sources.search_shows(body.title)
        except sources.SourceError as exc:
            raise HTTPException(502, str(exc)) from None
        await service.save_choices(db, user, session_id, shows)
        await db.commit()
        return {"shows": shows}


@router.post("/prices/lookup")
@limiter.limit("12/minute")
async def lookup_price(session_id: str, body: PriceLookup, request: Request):
    user = request.state.user_id
    async with get_db() as db:
        await _owned(db, session_id, user)
        try:
            quote = await sources.steam_price(body.app_id)
        except sources.SourceError as exc:
            raise HTTPException(502, str(exc)) from None
        await service.save_choices(db, user, session_id, [quote])
        await db.commit()
        return quote


async def _enqueue(user, session_id, request_id, **args):
    async with get_db() as db:
        await db.execute("BEGIN IMMEDIATE")
        await _owned(db, session_id, user)
        task = await service.enqueue(db, user, session_id, request_id, **args)
        await db.commit()
        errand_worker.notify()
        return task


@router.post("/discover")
@limiter.limit("15/minute")
async def discover(session_id: str, body: Discover, request: Request):
    return await _enqueue(request.state.user_id, session_id, body.request_id, keywords=list(dict.fromkeys(body.keywords)),
                          interval=body.interval_hours, budget=body.max_calls, from_interest=body.from_interest)


@router.post("/watch")
@limiter.limit("15/minute")
async def watch(session_id: str, body: Watch, request: Request):
    return await _enqueue(request.state.user_id, session_id, body.request_id, token=body.token, interval=body.interval_hours)


@router.post("/price")
@limiter.limit("15/minute")
async def watch_price(session_id: str, body: PriceWatch, request: Request):
    return await _enqueue(request.state.user_id, session_id, body.request_id, token=body.token,
                          interval=body.interval_hours, threshold=body.threshold_cents, budget=body.max_calls)


@router.patch("/{task_id}")
async def change(session_id: str, task_id: str, body: Update, request: Request):
    async with get_db() as db:
        await db.execute("BEGIN IMMEDIATE")
        task = await service.owned(db, request.state.user_id, session_id, task_id)
        updated = await service.change(db, task, body.status, body.interval_hours, body.threshold_cents)
        await db.commit()
        errand_worker.notify(task_id if task["status"] == "running" else None)
        return updated


@router.post("/{task_id}/feedback")
async def feedback(session_id: str, task_id: str, body: Feedback, request: Request):
    async with get_db() as db:
        await db.execute("BEGIN IMMEDIATE")
        task = await service.owned(db, request.state.user_id, session_id, task_id)
        result = await service.dislike(db, task, body.url)
        await db.commit()
        return result
