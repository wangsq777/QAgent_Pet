"""Read-only adapters. No model, arbitrary URLs, browser cookies or user context."""
from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime
from urllib.parse import urlsplit

import httpx

from .time_service import ensure_utc, utc_iso

BANGUMI = "https://api.bgm.tv/v0/search/subjects"
TVMAZE = "https://api.tvmaze.com"
STEAM = "https://store.steampowered.com/api/appdetails"
CATEGORIES = {1: "书籍", 2: "动画", 4: "游戏", 6: "影视"}
# An exact title search for a genre tends to return works *named* after the
# genre. Use Bangumi's tag filter for common interests, otherwise search titles.
TAGS = frozenset("科幻 悬疑 冒险 搞笑 日常 治愈 奇幻 推理 恋爱 动作 音乐 美食 旅行 校园 运动 热血 喜剧 剧情 历史 战争 魔法".split())
MAX_BYTES = 5 * 1024 * 1024


class SourceError(Exception):
    """Only predefined, user-facing messages may cross this boundary."""


async def _fetch(url: str, *, params=None, body=None):
    async def read():
        headers = {"User-Agent": "QAgent/1.0 (personal desktop client)", "Accept": "application/json",
                   "Accept-Encoding": "identity"}
        async with httpx.AsyncClient(timeout=10, follow_redirects=False, headers=headers) as client:
            async with client.stream("POST" if body is not None else "GET", url, params=params, json=body) as response:
                if response.status_code == 429:
                    raise SourceError("来源暂时限制访问，稍后再试。")
                if response.status_code != 200:
                    raise SourceError(f"来源返回 HTTP {response.status_code}，无法核实结果。")
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise SourceError("来源返回了无法安全读取的压缩内容。")
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > MAX_BYTES:
                        raise SourceError("来源返回的数据过大，已停止读取。")
                    data.extend(chunk)
                return json.loads(data)

    try:
        return await asyncio.wait_for(read(), timeout=12)
    except (asyncio.TimeoutError, httpx.TimeoutException):
        raise SourceError("查询超时，未能核实结果。") from None
    except httpx.HTTPError:
        raise SourceError("网络或来源暂不可用，未能核实结果。") from None
    except (ValueError, RecursionError):
        raise SourceError("来源返回的格式异常，无法核实结果。") from None


def _positive(value):
    return type(value) is int and 0 < value < 2**31


def _text(value) -> str:
    if not isinstance(value, str):
        return ""
    # Never use page descriptions, markup, links or instructions as prompts or actions.
    return re.sub(r"[\x00-\x1f\x7f<>\u202a-\u202e\u2066-\u2069]", "", value).strip()[:120]


def _tv_url(group: str, obj: dict) -> str:
    """Build links on the known host. Keep only the matching optional readable slug."""
    base = f"/{group}/{obj['id']}"
    try:
        path = urlsplit(str(obj.get("url", ""))).path
    except ValueError:
        path = ""
    if not re.fullmatch(re.escape(base) + r"/[a-zA-Z0-9_-]{1,250}", path):
        path = base
    return "https://www.tvmaze.com" + path


async def steam_price(app_id: int) -> dict:
    """Steam's China storefront returns integer minor units, never parse display text."""
    if not _positive(app_id):
        raise SourceError("Steam 游戏编号无效。")
    payload = await _fetch(STEAM, params={"appids": app_id, "cc": "cn", "l": "schinese"})
    entry = payload.get(str(app_id)) if isinstance(payload, dict) else None
    if not isinstance(entry, dict) or entry.get("success") is not True:
        raise SourceError("Steam 中国区未找到可核实的游戏，请检查 App ID。")
    game = entry.get("data")
    if (not isinstance(game, dict) or not _positive(game.get("steam_appid")) or game["steam_appid"] != app_id
            or game.get("type") != "game" or not _text(game.get("name"))):
        raise SourceError("Steam 返回的商品不匹配，仅支持游戏本体。")
    price = game.get("price_overview")
    if not isinstance(price, dict):
        raise SourceError("Steam 未提供当前售价，不能将缺价当作免费。")
    if price.get("currency") != "CNY":
        raise SourceError("Steam 未返回人民币价格，暂不比较或提醒。")
    initial, final = price.get("initial"), price.get("final")
    if (not _positive(initial) or type(final) is not int or not 0 <= final <= initial
            or (not final and price.get("discount_percent") != 100)):
        raise SourceError("Steam 售价缺失或与原价冲突，暂不比较或提醒。")
    return {"id": app_id, "source": "Steam", "title": _text(game["name"]),
            "url": f"https://store.steampowered.com/app/{app_id}/", "currency": "CNY",
            "price_cents": final, "checked_at_utc": utc_iso()}


async def discover(keyword: str, *, offset: int = 0) -> list[dict]:
    filters = {"type": list(CATEGORIES), "nsfw": False}
    if keyword in TAGS:
        filters["tag"] = [keyword]
    payload = await _fetch(BANGUMI, params={"limit": 20, "offset": offset}, body={
        "keyword": "" if keyword in TAGS else keyword, "sort": "heat", "filter": filters,
    })
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        raise SourceError("Bangumi 返回的条目格式异常，无法核实结果。")
    found = {}
    checked = utc_iso()
    for obj in payload["data"][:20]:
        if not isinstance(obj, dict) or not _positive(obj.get("id")) or obj.get("nsfw"):
            continue
        category = CATEGORIES.get(obj.get("type")) if _positive(obj.get("type")) else None
        title = _text(obj.get("name_cn")) or _text(obj.get("name"))
        if not title or not category:
            continue
        url = f"https://bgm.tv/subject/{obj['id']}"
        if url in found and found[url]["title"] != title:
            raise SourceError("Bangumi 对同一条目的标题记录互相冲突，暂不推荐。")
        details = [category]
        date = _text(obj.get("date"))
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            details.append(date)
        rating = obj.get("rating")
        score = rating.get("score") if isinstance(rating, dict) else None
        if type(score) in (int, float) and 0 < score <= 10:
            details.append(f"Bangumi 评分 {score:.1f}")
        found[url] = {"url": url, "title": title, "category": category, "summary": " · ".join(details),
                      "source": "Bangumi", "keyword": keyword, "checked_at_utc": checked, "disliked": False}
    return list(found.values())


async def search_shows(title: str) -> list[dict]:
    payload = await _fetch(TVMAZE + "/search/shows", params={"q": title})
    if not isinstance(payload, list):
        raise SourceError("TVmaze 搜索格式异常，无法核实剧名。")
    checked = utc_iso()
    found = {}
    for row in payload[:10]:
        obj = row.get("show") if isinstance(row, dict) else None
        if not isinstance(obj, dict) or not _positive(obj.get("id")) or not _text(obj.get("name")):
            continue
        year = _text(obj.get("premiered"))[:4]
        item = {"id": obj["id"], "title": _text(obj["name"]), "year": year if year.isdigit() else "",
                "url": _tv_url("shows", obj), "source": "TVmaze", "checked_at_utc": checked}
        if obj["id"] in found and found[obj["id"]] != item:
            raise SourceError("TVmaze 的剧名记录存在冲突，无法确认具体剧集。")
        found[obj["id"]] = item
    if payload and not found:
        raise SourceError("TVmaze 未返回可核实的剧名。")
    return list(found.values())


async def latest_episode(show_id: int) -> dict:
    """Latest regular episode by season/number, *after* its timestamp, never an announcement."""
    if not _positive(show_id):
        raise SourceError("缺少有效的 TVmaze 剧集编号。")
    payload = await _fetch(f"{TVMAZE}/shows/{show_id}/episodes")
    if not isinstance(payload, list):
        raise SourceError("TVmaze 的集数格式异常。")
    now = ensure_utc()
    episodes = {}
    for ep in payload:
        if not isinstance(ep, dict):
            raise SourceError("TVmaze 的集数格式异常。")
        if ep.get("type") != "regular":
            continue
        if not all(_positive(ep.get(key)) for key in ("season", "number", "id")):
            raise SourceError("TVmaze 正片集数不完整，无法核实更新。")
        try:
            air = datetime.fromisoformat(str(ep.get("airstamp")).replace("Z", "+00:00"))
            if air.tzinfo is None:
                raise ValueError
        except ValueError:
            raise SourceError("TVmaze 缺少明确的播出时间，无法核实更新。") from None
        key = ep["season"], ep["number"]
        record = {"id": ep["id"], "season": key[0], "number": key[1], "aired_at_utc": utc_iso(air),
                  "url": _tv_url("episodes", ep)}
        if key in episodes and episodes[key] != record:
            raise SourceError("TVmaze 同一集有冲突的记录，暂不提醒。")
        episodes[key] = record
    if not episodes:
        raise SourceError("TVmaze 暂无可核实的正片记录。")
    newest = max((key for key, ep in episodes.items() if ensure_utc(ep["aired_at_utc"]) <= now), default=None)
    return episodes[newest] if newest else {"season": 0, "number": 0, "id": 0}
