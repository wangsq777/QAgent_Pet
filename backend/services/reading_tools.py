"""Owner-scoped local reader tools. Never expose book contents or filesystem paths."""
from __future__ import annotations

from .tool_executor import LocalToolContext, tool_executor


async def _catalog(context: LocalToolContext, book_id: str | None = None) -> list[dict]:
    # The reader shows built-ins and the user's own imports. A progress row
    # must refer to this edition and to a chapter that still belongs to it.
    cursor = await context.db.execute(
        """SELECT b.book_id, b.title, b.author, s.book_id IS NOT NULL AS on_shelf,
                  c.chapter_id, c.title AS chapter_title, p.position, p.percent,
                  p.last_read_at_utc, p.status
           FROM novel_books b
           LEFT JOIN novel_shelves s ON s.book_id=b.book_id AND s.user_id=:owner
           LEFT JOIN novel_progress p ON p.book_id=b.book_id AND p.user_id=:owner
                AND p.content_version=b.content_version
           LEFT JOIN novel_chapters c ON c.book_id=b.book_id AND c.chapter_id=p.last_chapter_id
           WHERE b.status='published'
             AND ((b.owner_user_id IS NULL AND b.content_source='builtin') OR b.owner_user_id=:owner)
             AND (:book IS NULL OR b.book_id=:book)
             AND EXISTS (SELECT 1 FROM novel_chapters WHERE book_id=b.book_id)
           ORDER BY c.chapter_id IS NOT NULL DESC, julianday(p.last_read_at_utc) DESC,
                    s.added_at_utc DESC, b.title, b.book_id""",
        {"owner": context.user_id, "book": book_id},
    )
    return [dict(row) for row in await cursor.fetchall()]


async def list_bookshelf(context: LocalToolContext) -> list[dict]:
    return await _catalog(context)


async def get_reading_progress(context: LocalToolContext, book_id: str | None = None) -> list[dict]:
    return [book for book in await _catalog(context, book_id) if book["chapter_id"]]


def reader_option(book: dict) -> dict:
    title = book["title"].strip().strip("《》")
    chapter = book["chapter_id"]
    position = book["position"] if chapter else 0
    percent = book["percent"] if chapter else 0
    if chapter:
        detail = f"{book['chapter_title']} · 第 {position + 1} 段 · {int(percent * 100)}%"
    else:
        detail = "从头开始"
    if book["author"]:
        detail = f"{book['author']} · {detail}"
    return {"type": "reader", "book_id": book["book_id"], "label": f"《{title}》",
            "detail": detail, "chapter_id": chapter, "position": position, "percent": percent}


async def open_book(context: LocalToolContext, book_id: str) -> dict:
    # Revalidate ownership at the action boundary, even after a successful search.
    books = await _catalog(context, book_id)
    if not books:
        raise KeyError("Book not found")
    return reader_option(books[0])


tool_executor.register("list_bookshelf", list_bookshelf, local_only=True)
tool_executor.register("get_reading_progress", get_reading_progress, local_only=True)
tool_executor.register("open_book", open_book, local_only=True)
