"""Turn explicit user requests into local reader or timed-break cards."""
from __future__ import annotations

import re
from datetime import timedelta

from .memory_schema import pet_key
from .memory_store import memory_store
from .reading_tools import reader_option
from .time_service import localize
from .tool_executor import LocalToolContext, tool_executor


class _Unavailable(Exception):
    pass


async def _call(context: LocalToolContext, name: str, **args):
    result = await tool_executor.execute(name, args, context=context)
    if not result.success:
        # A failed local action must never fall through to a remote model.
        raise _Unavailable(name)
    return result.result


_SHELF = {"type": "shelf", "label": "打开书架", "detail": "查看全部书籍或导入新书"}


def _choices(reply: str, books: list[dict]) -> dict:
    options = [reader_option(book) for book in books[:6]]
    if not options or len(books) > len(options):
        options.append(_SHELF)
    return {"reply": reply, "action": {"type": "reader", "auto_open": False, "options": options}}


async def _open(context, book):
    option = await _call(context, "open_book", book_id=book["book_id"])
    where = f"，从{book['chapter_title']}第 {option['position'] + 1} 段继续" if option["chapter_id"] else ""
    return {"reply": f"这就打开{option['label']}{where}。",
            "action": {"type": "reader", "auto_open": True, "options": [option]}}


def _title(text: str) -> str:
    return re.sub(r"\s+", "", text).strip("《》").casefold()


# Require a complete command. In particular, quoted text, negations, book
# reviews and discussions about how to use the reader must not launch it.
_SHELF_QUERY = re.compile(
    r"(?:打开|看看|看一下|查看|查一下|显示|列出|去|进入)?(?:我(?:的)?)?"
    r"(?:书架(?:上|里)?(?:都?有(?:哪些|什么|啥)书)?|有哪些书|有什么书|图书列表|小说列表|阅读器)"
)
_WHEN = r"(?:昨天|昨日|昨晚|今天|上次|之前|最近|刚才)"
_READING = r"(?:小说|书籍?|故事)"
_PROGRESS = re.compile(
    rf"(?:查查|看看|查看|查一下|告诉我)?(?:我(?:的)?)?{_WHEN}?(?:我)?(?:看|读)?(?:的|过的)?"
    rf"(?:这本|那本)?{_READING}?(?:的)?(?:阅读进度|进度|(?:看|读|阅读)?到了?(?:哪[里儿]?|第?几[章段])(?:了)?|"
    rf"(?:看|读)(?:了|过)?(?:什么|哪本)书|读了多少)"
)
_RESUME = re.compile(
    rf"(?:继续|接着|恢复|续)(?:看|读|阅读)?(?:我)?{_WHEN}?(?:看|读)?(?:过|了|到一半)?(?:的)?(?:那本|那部)?{_READING}"
    rf"|(?:继续阅读|接着读|继续读|续读|恢复阅读)|(?:打开|读|看){_WHEN}(?:看|读)?(?:过|到一半)?的(?:那本)?{_READING}"
)
_PICK = re.compile(r"(?:打开|阅读|读|看|看看|读读|找|选)(?:本|一本|会儿?|一会儿?|点)?(?:小说|书籍?)")
_NAMED = re.compile(r"(?:打开|翻开|开始阅读|阅读|读|看|继续看|继续读|继续阅读|接着看|接着读|续读)(?:小说|这本书)?《([^《》]{1,200})》")
_BARE = re.compile(r"(?:打开|翻开|阅读|继续读|继续看|接着读|接着看|读|看)([^《》。，,？?！!]{1,200})")


async def _reading(context, text: str):
    if _SHELF_QUERY.fullmatch(text):
        books = await _call(context, "list_bookshelf")
        shelf = [book for book in books if book["on_shelf"]]
        if shelf:
            return _choices(f"书架上有 {len(shelf)} 本书，想读哪本？", shelf)
        return _choices("还没有收藏的书，可以先挑一本读。", books)
    if _PICK.fullmatch(text):
        return _choices("今天想读哪一本？", await _call(context, "list_bookshelf"))

    quoted = re.search(r"《([^《》]{1,200})》", text)
    query = text.replace(quoted[0], "这本书") if quoted else text
    progress = _PROGRESS.fullmatch(query) and re.search(r"书|故事|小说|读|看到", query)
    resume = _RESUME.fullmatch(text)
    if resume or (progress and not quoted):
        books = await _call(context, "get_reading_progress")
        day = re.search(r"昨天|昨日|昨晚|今天", text)
        if day:
            row = await (await context.db.execute(
                "SELECT timezone FROM proactive_settings WHERE user_id=?", (context.user_id,)
            )).fetchone()
            zone = row[0] if row else "Asia/Shanghai"
            date = localize(None, zone).date() - timedelta(days=int(day[0] != "今天"))
            books = [b for b in books if b["last_read_at_utc"]
                     and localize(b["last_read_at_utc"], zone).date() == date]
        if resume:
            books = [b for b in books if b["status"] != "completed"]
        if not books:
            when = day[0] if day else ""
            return _choices(f"{when}没有找到可接着读的记录，选一本看看吧。",
                            await _call(context, "list_bookshelf"))
        if resume and len(books) == 1:
            return await _open(context, books[0])
        if resume:
            return _choices("有好几本书读到一半，想从哪本继续？", books)
        return _choices("这是你的阅读进度。", books)

    named = _NAMED.fullmatch(text)
    match = quoted if quoted and progress else named or _BARE.fullmatch(text)
    if not match:
        return None
    books = await _call(context, "list_bookshelf")
    target = _title(match[1])
    matches = [b for b in books if _title(b["title"]) == target]
    if not matches:
        if not quoted:
            # e.g. “打开窗户” or “看天气” is not a book request.
            return None
        return _choices("没有找到这本书，可以换一本或去书架导入。", books)
    if len(matches) > 1:
        return _choices("有几本同名的书，想看哪本？", matches)
    if progress:
        records = await _call(context, "get_reading_progress", book_id=matches[0]["book_id"])
        return _choices("这是这本书的阅读进度。" if records else "这本书还没有阅读记录。", matches)
    return await _open(context, matches[0])


_DURATION = re.compile(r"(?:[0-9]{1,4}|[一二两三四五六七八九十]{1,3})(?:分钟|个?小时)|半个?小时|一刻钟")
_BREAK = re.compile(
    r"(?:陪我|一起|让我|想|我想|来|咱们)?(?:摸(?:一?会儿?|个|一下)?鱼|休息(?:一?会儿?|一下)?|放松(?:一下|一?会儿?)?|"
    r"打发(?:一下)?时间|能(?:做点什么|干嘛)|有什么好玩的|做点什么|推荐点好玩的)"
)
_FEEDS = {
    "bilibili": ("看看 B 站", "挑一段感兴趣的视频", r"b站|bilibili|哔哩|动漫|游戏|科普|科技|(?<!短)视频"),
    "douyin": ("刷刷抖音", "看几条短视频", r"抖音|短视频"),
    "xiaohongshu": ("逛逛小红书", "翻几篇图文笔记", r"小红书|图文|美食|穿搭|旅行|旅游|摄影"),
    "taobao": ("逛逛淘宝", "看看收藏的好物", r"淘宝|购物|网购"),
}
_READER = r"小说|读书|阅读|看书|文学|故事|读会儿?书|看会儿?书"


def _minutes(value: str) -> int:
    if value.startswith("半"):
        return 30
    if value == "一刻钟":
        return 15
    num = value.rstrip("分钟个小时").replace("两", "二")
    if num.isdigit():
        n = int(num)
    else:
        digits = "零一二三四五六七八九"
        tens, sep, ones = num.partition("十")
        if len(tens) > 1 or len(ones) > 1 or "十" in ones:
            return 0
        n = ((digits.index(tens or "一") * 10 + digits.index(ones or "零"))
             if sep else digits.index(tens))
    return n * 60 if value.endswith("小时") else n


def _break_request(text: str):
    duration = _DURATION.search(text)
    if not duration:
        return (10, "") if _BREAK.fullmatch(text) and "摸" in text else None
    before, after = text[:duration.start()], text[duration.end():]
    if _BREAK.fullmatch(before) and not after:
        return _minutes(duration[0]), ""
    if not re.fullmatch(r"(?:我)?(?:现在|今天)?(?:有|还有|只有|就有|只剩下?|剩下?|空出|能休息)?", before):
        return None
    activity = re.sub(r"^(?:的?(?:空闲时间|时间|空闲|空档))?[，,]?", "", after)
    if not activity and not before:
        return None
    if activity and not _BREAK.fullmatch(activity) and not re.fullmatch(
        r"(?:我想|想|来|陪我)?(?:看看?|刷刷?|逛逛?|读)?(?:会儿?|一会儿?|点)?"
        r"(?:小说|书|阅读|视频|短视频|b站|抖音|小红书|淘宝)", activity, re.I
    ):
        return None
    return _minutes(duration[0]), activity


async def _preferences(db, session):
    identity = dict(session, pet_key=pet_key(session))
    clause, params = memory_store.access(identity)
    excluded = await memory_store.exclusions(identity)
    rows = await (await db.execute(
        f"SELECT predicate,value,content FROM memory_entries WHERE {clause} AND status='active' "
        "AND predicate IN ('interest','avoidance')", params,
    )).fetchall()
    preferences = {"interest": [], "avoidance": []}
    for row in rows:
        if memory_store.redacted(row["content"], "", excluded) == row["content"]:
            preferences[row["predicate"]].append(row["value"].casefold())
    return preferences["interest"], preferences["avoidance"]


async def _break_card(context, session, minutes, activity):
    if not 1 <= minutes <= 240:
        return {"reply": "这次想休息多久？可以选 1 到 240 分钟。", "action": None}
    interests, avoid = await _preferences(context.db, session)
    likes, dislikes = "、".join(interests), "、".join(avoid)
    books = await _call(context, "list_bookshelf")
    books = [b for b in books if not any(v and v in _title(b["title"]) for v in avoid)]
    # The catalog is already ordered by last read time. Prefer an unfinished
    # book, then one matching an interest, then a fresh book over a finished one.
    books.sort(key=lambda b: (bool(b["chapter_id"]) and b["status"] != "completed",
                              any(v and v in _title(b["title"]) for v in interests),
                              b["status"] != "completed"), reverse=True)
    choices = []

    def add(option, keywords, weight):
        if re.search(keywords, dislikes, re.I):
            return
        priority = 2 if re.search(keywords, activity, re.I) else int(bool(re.search(keywords, likes, re.I)))
        choices.append((priority, weight, option))

    if books:
        book = books[0]
        weight = 6 if book["chapter_id"] and book["status"] != "completed" else (3 if minutes <= 5 else 4)
        add(reader_option(book), _READER, weight)
    short = minutes <= 5
    for site, (label, detail, keywords) in _FEEDS.items():
        if site == "taobao" and not re.search(keywords, likes + activity, re.I):
            continue
        if site in ("bilibili", "douyin") and "视频" in avoid:
            continue
        weight = {"bilibili": 1 if short else 3, "douyin": 4 if short else 1,
                  "xiaohongshu": 2, "taobao": 1}[site]
        add({"type": "feed", "site": site, "label": label, "detail": detail}, keywords, weight)
    choices.sort(key=lambda x: x[:2], reverse=True)
    if not choices:
        return {"reply": "暂时没找到合你喜好的选项，想怎么度过这段时间？", "action": None}
    return {"reply": f"我陪你休息 {minutes} 分钟。选一个开始吧，也可以设个结束提醒。",
            "action": {"type": "leisure", "minutes": minutes, "auto_open": False,
                       "options": [choice[2] for choice in choices[:3]]}}


async def detect_leisure(db, session: dict, message: str) -> dict | None:
    text = re.sub(r"\s+", "", message).rstrip("。？！.!?~～")
    if not text or len(text) > 256:
        return None
    text = re.sub(r"^(?:麻烦你|能不能|可以|请|帮我|给我|替我|我想要|我想|我要)+", "", text)
    text = re.sub(r"(?:好吗|可以吗|吧|呀|吗|呢)$", "", text)
    context = LocalToolContext(db, session["user_id"])
    request = _break_request(text)
    try:
        if request:
            return await _break_card(context, session, *request)
        return await _reading(context, text)
    except _Unavailable:
        return {"reply": "暂时读不到书架，稍后再试试吧。", "action": None}
