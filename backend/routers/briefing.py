"""Build a transient, source-attributed timeline without sending notes to a model."""
import asyncio
from collections import defaultdict
from datetime import date
import json
import re
from urllib.parse import quote, unquote

from fastapi import APIRouter, HTTPException, Request
import httpx
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from backend.routers.memories import owned
from backend.services.time_service import utc_iso

router = APIRouter(prefix="/api/sessions/{session_id}/briefing", tags=["briefing"])
WIKI = "https://zh.wikipedia.org/wiki/"
API = "https://zh.wikipedia.org/w/api.php"
LINK_ERROR = "只支持 https://zh.wikipedia.org/wiki/词条名，请移除参数、锚点或改为粘贴原文。"


class Material(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    source: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=12000)


class Briefing(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(default="", max_length=1024)
    consent: StrictBool = False
    materials: list[Material] = Field(default_factory=list, max_length=4)


def article_title(url):
    # The supplied URL is never requested. Reject special pages, multi-title
    # queries, alternate authorities, escape sequences and path traversal.
    if not url.startswith(WIKI) or re.search(r"\s", url):
        raise HTTPException(422, LINK_ERROR)
    try:
        title = unquote(url[len(WIKI):], errors="strict").replace("_", " ").strip()
        if (not re.fullmatch(r"[\w .·・，、（）()《》'’–—-]+", title)
                or title in (".", "..") or len(title.encode()) > 255):
            raise HTTPException(422, LINK_ERROR)
    except UnicodeError:
        raise HTTPException(422, LINK_ERROR)
    return title


async def wiki_extract(title):
    params = {"action": "query", "format": "json", "formatversion": 2,
              "prop": "extracts|info", "explaintext": 1, "titles": title}
    headers = {"User-Agent": "QAgent-Pet/1.0 (user-initiated event timeline)",
               "Accept-Encoding": "identity"}
    async with httpx.AsyncClient(timeout=6, follow_redirects=False) as client:
        async with client.stream("GET", API, params=params, headers=headers) as response:
            if response.status_code != 200 or response.headers.get("content-encoding", "identity") != "identity":
                raise ValueError("Unavailable article")
            raw = bytearray()
            async for chunk in response.aiter_bytes():
                if len(raw) + len(chunk) > 1_000_000:
                    raise ValueError("Article too large")
                raw.extend(chunk)
    data = json.loads(raw)
    pages = data["query"]["pages"]
    if len(pages) != 1:
        raise ValueError("Expected one article")
    page = pages[0]
    if (page.get("ns") != 0 or "redirect" in page or "missing" in page
            or not isinstance(page.get("extract"), str) or not page["extract"].strip()):
        raise ValueError("No plain text")
    return page["extract"]


# A complete calendar day in the original sentence is required. Never infer
# missing years, use the fetch date or assign a range to one of its endpoints.
DAY = re.compile(r"(?<!\d)(\d{4})(?:年(\d{1,2})月(\d{1,2})[日号號]|([./-])(\d{1,2})\4(\d{1,2})(?!\d))")
RUMOR = re.compile(r"网传|網傳|传言|傳言|谣言|謠言|传闻|傳聞|据传|據傳|听说|聽說|据说|據說|爆料|疑似|或将|可能|据悉|消息人士|据称|據稱|"
                   r"尚?未(?:获|獲|经|經|被|得到|能)?(?:证实|證實|确认|確認|核实|核實)|未经核查|有待|无法证实|無法證實|没有证实|没有确认|[?？]")
DENIAL = re.compile(r"辟谣|闢謠|否认|否認|澄清|不属实|不屬實|失实|不实|不實")
REPLY = re.compile(r"回应|回應|声明|聲明|答复|回覆|通报|通報|公告")
CONFIRM = re.compile(r"(?:官方|警方|主办方|主辦方|当事人|當事人|组委会|組委會|调查组|調查組)(?:已|正式|发布公告|發佈公告)?(?:证实|證實|确认|確認)|经核实|經核實|经查证|經查證")
PREFIX = re.compile(r"^(?:官方|警方|主办方|主辦方|当事人|當事人|组委会|組委會|调查组|調查組)?"
                    r"(?:发布公告|正式|已)?(?:网传|網傳|据传|據傳|传言|傳言|传闻|傳聞|证实|證實|确认|確認|经核实|經核實|通报|通報|回应|回應|表示|宣布|称|稱|否认|否認|辟谣|闢謠)(?:称|稱)?")
NEGATIVE = re.compile(r"(?:并未|并没有|并非|没有|沒有|未曾|不会|不會|未|不)(?=取消|延期|开幕|结束|发生|停办|举行|停止|关闭|开放|发布|解散|参加|离开|完成|启动|上映|签约|到场|出席)|否认|否認|辟谣|闢謠|不属实|不屬實|不实|不實")


def classify(sentence):
    if DENIAL.search(sentence):
        return "response"
    if RUMOR.search(sentence):
        return "rumor"
    if CONFIRM.search(sentence):
        return "confirmed_by_source"
    return "response" if REPLY.search(sentence) else "record"


def comparison_key(statement):
    """Compare only near-verbatim propositions, never infer independent verification."""
    compact = re.sub(r"[\s，,。！!？?：:、‘’“”「」\u3000]", "", statement)
    negative = NEGATIVE.findall(compact)
    if len(negative) > 1:
        return "", False
    claim = NEGATIVE.sub("", PREFIX.sub("", compact))
    return claim, bool(negative)


def timeline(documents):
    events = []
    groups = defaultdict(list)
    skipped = 0
    for source, text in documents:
        seen = set()
        for sentence in re.split(r"(?<=[。！？!?；;])|[\r\n]+", text):
            sentence = sentence.strip()
            match = DAY.search(sentence)
            if not match or sentence in seen:
                continue
            seen.add(sentence)
            if len(sentence) > 600 or DAY.search(sentence, match.end()):
                skipped += 1
                continue
            year, month, day, _, m, d = match.groups()
            try:
                when = date(int(year), int(month or m), int(day or d)).isoformat()
            except ValueError:
                skipped += 1
                continue
            statement = sentence[:match.start()] + sentence[match.end():]
            if not re.search(r"[^\W\d_]", statement):
                continue
            event = {"date": when, "quote": sentence, "source": source,
                     "kind": classify(sentence), "comparison": ""}
            events.append(event)
            claim, negative = comparison_key(statement)
            if len(claim) >= 4:
                groups[when, claim].append((event, negative))
    for group in groups.values():
        sources = {item["source"]["name"].strip().casefold() for item, _ in group}
        if len({negative for _, negative in group}) > 1:
            for item, _ in group:
                item["comparison"] = "conflict"
        elif len(sources) > 1:
            for item, _ in group:
                item["comparison"] = "consistent"
    events.sort(key=lambda item: item["date"])
    warnings = []
    if skipped:
        warnings.append(f"已略过 {skipped} 句日期无效、含多个完整日期或超过 600 字的原文。")
    if len(events) > 100:
        warnings.append(f"共找到 {len(events)} 条，仅展示时间最早的 100 条。")
    return events[:100], warnings


@router.post("")
async def build_briefing(session_id: str, body: Briefing, request: Request):
    await owned(session_id, request)
    documents = [({"name": item.source}, item.text) for item in body.materials]
    warning = ""
    if body.url:
        title = article_title(body.url)
        if not body.consent:
            raise HTTPException(422, "读取词条前，请先同意将词条名发送至中文维基百科。")
        try:
            text = await asyncio.wait_for(wiki_extract(title), timeout=9)
        except (httpx.HTTPError, asyncio.TimeoutError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError):
            warning = "未能读取词条，可能是网络不可用、词条不存在或发生跳转。可粘贴原文继续整理。"
        else:
            documents.append(({"name": "中文维基百科 · " + title, "url": WIKI + quote(title.replace(" ", "_")),
                               "checked_at_utc": utc_iso()}, text))
    elif not documents:
        raise HTTPException(422, "请填写事件链接或粘贴带有完整日期的材料。")
    events, warnings = timeline(documents)
    if warning:
        warnings.insert(0, warning)
    return {"events": events, "warnings": warnings, "sources": [source for source, _ in documents]}
