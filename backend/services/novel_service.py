from __future__ import annotations

import re
from datetime import datetime
from .novel_storage_service import get_owned_book
from .time_service import utc_iso


async def init_reading_history(db):
    """Keep bookmark boundaries only. Never duplicate imported text."""
    await db.execute("""
        CREATE TABLE IF NOT EXISTS novel_read_boundaries (
            user_id TEXT NOT NULL, book_id TEXT NOT NULL, chapter_id TEXT NOT NULL, content_version TEXT NOT NULL,
            position INTEGER NOT NULL, prefix_length INTEGER NOT NULL, read_length INTEGER NOT NULL,
            request_id TEXT NOT NULL, PRIMARY KEY(user_id, book_id, chapter_id, content_version)
        )
    """)


async def save_progress(db, *, user_id: str, book_id: str, chapter_id: str | None, position: int, percent: float,
                        content_version: str, client_updated_at_utc: datetime, request_id: str) -> dict:
    """Position is the zero-based index of a non-blank paragraph within a chapter."""
    book = await get_owned_book(db, user_id, book_id)
    if not book:
        raise KeyError("book not found")
    if content_version != book["content_version"]:
        raise ValueError("book version has changed")
    if chapter_id:
        cursor = await db.execute(
            """SELECT content,
                      (SELECT COUNT(*) FROM novel_chapters WHERE book_id=c.book_id) AS total,
                      (SELECT COUNT(*) FROM novel_chapters
                       WHERE book_id=c.book_id AND chapter_index<=c.chapter_index) AS ordinal
               FROM novel_chapters c WHERE chapter_id=? AND book_id=?""",
            (chapter_id, book_id),
        )
        chapter = await cursor.fetchone()
        if not chapter:
            raise ValueError("chapter does not belong to book")
        offsets = []
        length = 0
        for line in chapter["content"].splitlines(keepends=True):
            if line.strip():
                offsets.append(length)
            length += len(line)
        if not offsets:
            offsets.append(0)
        if not 0 <= position < len(offsets):
            raise ValueError("paragraph does not belong to chapter")
        at_end = position == len(offsets) - 1 and percent >= chapter["ordinal"] / chapter["total"]
        if percent == 1 and (chapter["ordinal"] != chapter["total"] or not at_end):
            raise ValueError("completion requires the final paragraph")
    elif position or percent:
        raise ValueError("a reading position requires a chapter")

    # Compare at write time. A delayed save from a hidden reader must not win
    # between a SELECT and an unconditional UPSERT. utc_iso emits Z and omits
    # the fractional part for whole seconds, so compare without that suffix.
    written = await db.execute(
        """INSERT INTO novel_progress(user_id,book_id,last_chapter_id,position,percent,status,
                                      content_version,last_read_at_utc,updated_at_utc,request_id)
           VALUES(?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(user_id,book_id) DO UPDATE SET
               last_chapter_id=excluded.last_chapter_id, position=excluded.position,
               percent=excluded.percent, status=excluded.status, content_version=excluded.content_version,
               last_read_at_utc=excluded.last_read_at_utc, updated_at_utc=excluded.updated_at_utc,
               request_id=excluded.request_id
           WHERE novel_progress.request_id IS NOT excluded.request_id
             AND (novel_progress.last_read_at_utc IS NULL OR
                  rtrim(novel_progress.last_read_at_utc,'Z') < rtrim(excluded.last_read_at_utc,'Z'))""",
        (user_id, book_id, chapter_id, position, percent, "completed" if percent == 1 else "reading",
         content_version, utc_iso(client_updated_at_utc), utc_iso(), request_id),
    )
    if written.rowcount and chapter_id:
        # Store the length measured when the bookmark is validated. A recap
        # later reads only these prefixes, and skips chapters never visited.
        await db.execute(
            """INSERT INTO novel_read_boundaries(user_id, book_id, chapter_id, content_version,
                                                 position, prefix_length, read_length, request_id)
               VALUES(?,?,?,?,?,?,?,?)
               ON CONFLICT(user_id,book_id,chapter_id,content_version) DO UPDATE SET
                   position=excluded.position, prefix_length=excluded.prefix_length,
                   read_length=excluded.read_length, request_id=excluded.request_id""",
            (user_id, book_id, chapter_id, content_version, position, offsets[position],
             length if at_end else offsets[position], request_id),
        )
    await db.commit()
    cursor = await db.execute("SELECT * FROM novel_progress WHERE user_id=? AND book_id=?", (user_id, book_id))
    return dict(await cursor.fetchone())


def _excerpt(text: str) -> str:
    """Favor a complete recent sentence, truncating long passages at 180 characters."""
    text = " ".join(text.split())
    if len(text) <= 180:
        return text
    tail = text[-179:]
    boundary = re.search(r"[。！？!?…][”」』]?", tail[:90])
    return tail[boundary.end():].lstrip() if boundary else "…" + tail


async def reading_recap(db, *, user_id: str, book_id: str) -> dict:
    """Read only previously recorded prefixes, never the current or a later paragraph."""
    cursor = await db.execute(
        """WITH bookmark AS (
               SELECT p.user_id, p.book_id, p.content_version, p.request_id, c.chapter_index
               FROM novel_progress p
               JOIN novel_books b ON b.book_id=p.book_id AND b.content_version=p.content_version
               JOIN novel_chapters c ON c.book_id=p.book_id AND c.chapter_id=p.last_chapter_id
               JOIN novel_read_boundaries h ON h.user_id=p.user_id AND h.book_id=p.book_id
                   AND h.content_version=p.content_version AND h.chapter_id=p.last_chapter_id
                   AND h.request_id=p.request_id AND h.position=p.position
               WHERE p.user_id=? AND p.book_id=? AND p.last_read_at_utc IS NOT NULL
                   AND b.status='published' AND (b.owner_user_id IS NULL OR b.owner_user_id=p.user_id)
           ), sources AS (
               SELECT c.chapter_index, c.chapter_id, c.title, m.request_id,
                      CASE WHEN c.chapter_index=m.chapter_index THEN h.prefix_length ELSE h.read_length END AS cutoff
               FROM bookmark m
               JOIN novel_read_boundaries h ON h.user_id=m.user_id AND h.book_id=m.book_id
                   AND h.content_version=m.content_version
               JOIN novel_chapters c ON c.chapter_id=h.chapter_id AND c.book_id=m.book_id
               WHERE c.chapter_index<=m.chapter_index
           )
           SELECT s.request_id, s.title, substr(c.content, MAX(1, s.cutoff-359), MIN(360, s.cutoff)) AS excerpt
           FROM sources s JOIN novel_chapters c ON c.chapter_id=s.chapter_id
           WHERE s.cutoff>0 ORDER BY s.chapter_index DESC LIMIT 3""",
        (user_id, book_id),
    )
    rows = await cursor.fetchall()
    sections = [{"chapter_title": row["title"], "excerpt": _excerpt(row["excerpt"])}
                for row in rows if row["excerpt"].strip()]
    return {
        "request_id": rows[0]["request_id"] if rows else None,
        "sections": sections[::-1],
        "message": "仅摘录已读原文，止于当前段落之前。" if sections else
                   "还没有可确认的已读段落。你读到哪里了？请先在正文中定位，再来回顾。",
    }
