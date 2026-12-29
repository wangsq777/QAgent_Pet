"""Private, deterministic gift and outing shortlists. Weather lookup is opt-in."""
from datetime import date, timedelta
from typing import Literal

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from backend.routers.memories import owned
from backend.services.time_service import localize, utc_iso
from backend.services.weather_service import weather_service, WEATHER_CODE_MAP

router = APIRouter(prefix="/api/sessions/{session_id}/plans", tags=["plans"])


class Plan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["gift", "outing"]
    budget: int = Field(ge=0, le=999999, strict=True)
    day: date
    timezone: str = Field(default="Asia/Shanghai", max_length=64)
    interest: Literal["photo", "books", "food", "walk", "any"] = "any"
    city: str = Field(default="", max_length=40)
    weather: StrictBool = False


# Costs are planning allowances, not claims about live availability or store prices.
# title, details, nominal budget, preparation days, interest, outdoors
GIFTS = (
    ("一封手写生日信", "写下三个共同回忆，留一段话约定下次见面。", 0, 0, "any", False),
    ("一本照片小册", "选 12 张照片，每张写一句拍摄时的故事。先核对当地冲印交期。", 80, 5, "photo", False),
    ("共读礼物", "从对方的想读清单挑一本书，在扉页写下你的推荐理由。", 60, 2, "books", False),
    ("一起做一顿饭", "问清饮食偏好，按预算挑一道对方喜欢的菜和一份甜点。", 100, 1, "food", False),
    ("定制散步地图", "把有共同回忆的地方画成一张路线卡，当天一起重走。", 10, 0, "walk", False),
)
OUTINGS = (
    ("旧照片放映会", "从相册各选五张照片，交换讲述当时没拍进画面里的事。", 0, 0, "photo", False),
    ("街区寻色", "步行选一条熟悉的路线，用一个小时拍下同一种颜色的十个细节。", 0, 0, "photo", True),
    ("近郊步道半日游", "早上出发，带水和简餐。提前确认步道开放情况与返程交通。", 60, 1, "walk", True),
    ("独立书店漫游", "各选一本书，读半小时后交换喜欢的段落。出发前核实营业时间。", 40, 0, "books", False),
    ("厨房旅行", "各选一道目的地小吃，按食材清单采购，在家一起做一餐。", 80, 0, "food", False),
    ("公园野餐", "预留一小时准备简餐，带野餐垫，选可随时避雨的路线。", 50, 0, "food", True),
)


async def forecast(city: str, day: date):
    coords = await weather_service._get_coordinates(city)
    if not coords:
        return None
    params = {"latitude": coords["latitude"], "longitude": coords["longitude"], "timezone": coords["timezone"],
              "start_date": day.isoformat(), "end_date": day.isoformat(),
              "daily": "weather_code,precipitation_probability_max,temperature_2m_max"}
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
            response = await client.get(weather_service.weather_url, params=params)
            response.raise_for_status()
            data = response.json()["daily"]
            if data["time"] != [day.isoformat()]:
                return None
            rain, high, code = (data[key][0] for key in
                                ("precipitation_probability_max", "temperature_2m_max", "weather_code"))
            if not (0 <= rain <= 100 and -90 <= high <= 65 and code in WEATHER_CODE_MAP):
                return None
            return {"city": coords["name"], "text": WEATHER_CODE_MAP[code], "rain": rain, "high": high,
                    "indoor": rain >= 50 or high >= 35 or high < 0 or code >= 45,
                    "source": "Open-Meteo", "checked_at_utc": utc_iso()}
    except (httpx.HTTPError, IndexError, KeyError, ValueError, TypeError):
        return None


def shortlist(plan, today, weather):
    days = (plan.day - today).days
    if days < 0:
        raise HTTPException(422, "请选择今天或之后的日期。")
    gift = plan.kind == "gift"
    candidates = []
    for title, detail, cost, prep, interest, outside in GIFTS if gift else OUTINGS:
        if cost > plan.budget or prep > days or (outside and weather and weather["indoor"]):
            continue
        match = plan.interest != "any" and interest == plan.interest
        candidates.append({"title": title, "detail": detail, "allowance": cost, "outdoors": outside,
                           "prepare_by": (plan.day - timedelta(days=prep)).isoformat(), "matches": match})
    candidates.sort(key=lambda item: (not item["matches"], item["allowance"] == 0, item["allowance"]))
    return candidates[:3]


@router.post("")
async def compare(session_id: str, body: Plan, request: Request):
    await owned(session_id, request)
    today = localize(None, body.timezone).date()
    weather = None
    warning = ""
    if body.weather:
        if body.kind != "outing" or not body.city.strip():
            raise HTTPException(422, "查询出游天气需要城市名。")
        if 0 <= (body.day - today).days <= 14:
            weather = await forecast(body.city.strip(), body.day)
        if not weather:
            warning = "未能核实当天预报。以下方案未筛除户外活动，请临近出发再查。"
    return {"weather": weather, "warning": warning, "items": shortlist(body, today, weather)}
