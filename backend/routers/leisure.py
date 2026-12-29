from fastapi import APIRouter, HTTPException, Request, UploadFile, File
from backend.database import get_db
from backend.schemas import LeisureSessionCreateRequest, LeisureSettingsRequest, NovelProgressRequest
from backend.services.leisure_session_service import close_session, open_session, pause_session, resume_session
from backend.services.module_registry import get_module, list_modules
from backend.services.novel_import_service import NovelImportError, parse_novel
from backend.services.novel_service import reading_recap, save_progress
from backend.services.novel_storage_service import delete_user_book, import_book, list_user_books
from backend.services.time_service import utc_iso

MAX_IMPORT_BYTES = 20 * 1024 * 1024  # 20MB cap; the global 1MB limit is bypassed for this path
SUPPORTED_IMPORT_EXTS = (".txt", ".epub", ".docx")

router = APIRouter(prefix="/api/leisure", tags=["leisure"])


@router.get("/modules")
async def modules():
    return {"modules": list_modules()}


@router.get("/modules/{module_id}")
async def module(module_id: str):
    value = get_module(module_id)
    if not value:
        raise HTTPException(status_code=404, detail="Module not found")
    return value


@router.post("/sessions")
async def create_session(body: LeisureSessionCreateRequest, request: Request):
    async with get_db() as db:
        try:
            return await open_session(db, user_id=request.state.user_id, module_id=body.module_id, content_ref_id=body.content_ref_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


@router.get("/sessions/active")
async def active_session(request: Request):
    async with get_db() as db:
        cursor = await db.execute("SELECT * FROM leisure_sessions WHERE user_id=? AND status IN ('active','paused','crashed') ORDER BY updated_at_utc DESC LIMIT 1", (request.state.user_id,))
        row = await cursor.fetchone()
        return {"session": dict(row) if row else None}


async def _session_action(session_id: str, request: Request, operation):
    async with get_db() as db:
        try:
            return await operation(db, user_id=request.state.user_id, session_id=session_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Session not found")
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))


async def _get_visible_book(db, book_id: str, user_id: str):
    """Built-in books are shared; imported books are owner-scoped."""
    cursor = await db.execute(
        "SELECT * FROM novel_books WHERE book_id=? AND status='published' "
        "AND (owner_user_id IS NULL OR owner_user_id=?)",
        (book_id, user_id),
    )
    return await cursor.fetchone()


@router.post("/sessions/{session_id}/pause")
async def pause(session_id: str, request: Request):
    return await _session_action(session_id, request, pause_session)


@router.post("/sessions/{session_id}/resume")
async def resume(session_id: str, request: Request):
    return await _session_action(session_id, request, resume_session)


@router.post("/sessions/{session_id}/close")
async def close(session_id: str, request: Request, reason: str = "user_exit"):
    return await _session_action(session_id, request, lambda db, **kwargs: close_session(db, reason=reason, **kwargs))


@router.get("/novels")
async def novels(request: Request):
    async with get_db() as db:
        # Built-in books (owner_user_id IS NULL) are shared; imported books are
        # only visible to their owner.
        cursor = await db.execute(
            "SELECT * FROM novel_books WHERE status='published' "
            "AND (owner_user_id IS NULL OR owner_user_id=?) ORDER BY title",
            (request.state.user_id,),
        )
        return {"books": [dict(row) for row in await cursor.fetchall()]}


@router.get("/novels/mine")
async def my_imports(request: Request):
    async with get_db() as db:
        return {"books": await list_user_books(db, request.state.user_id)}


@router.get("/recent-reading")
async def recent_reading(request: Request):
    async with get_db() as db:
        cursor = await db.execute(
            """SELECT b.book_id, b.title, p.percent, p.position, c.title AS chapter_title
               FROM novel_progress AS p
               JOIN novel_books AS b ON b.book_id=p.book_id
               JOIN novel_chapters AS c ON c.book_id=b.book_id AND c.chapter_id=p.last_chapter_id
               WHERE p.user_id=? AND p.last_read_at_utc IS NOT NULL
                 AND p.content_version=b.content_version AND b.status='published'
                 AND ((b.owner_user_id IS NULL AND b.content_source='builtin') OR b.owner_user_id=p.user_id)
               ORDER BY rtrim(p.last_read_at_utc, 'Z') DESC, b.book_id LIMIT 3""",
            (request.state.user_id,),
        )
        return {"books": [dict(row) for row in await cursor.fetchall()]}


@router.post("/novels/import")
async def import_novel(request: Request, file: UploadFile = File(...)):
    filename = file.filename or ""
    if not filename.lower().endswith(SUPPORTED_IMPORT_EXTS):
        raise HTTPException(status_code=400, detail="仅支持 TXT / EPUB / DOCX 格式")
    raw = await file.read()
    if len(raw) > MAX_IMPORT_BYTES:
        raise HTTPException(status_code=413, detail="文件过大，上限 20MB")
    if not raw:
        raise HTTPException(status_code=400, detail="文件为空")
    try:
        parsed = parse_novel(raw, filename=filename)
    except NovelImportError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except Exception as exc:  # noqa: BLE001 - surface a clear message for bad files
        raise HTTPException(status_code=422, detail=f"解析失败：{exc}")
    async with get_db() as db:
        result = await import_book(db, user_id=request.state.user_id, parsed=parsed, source_filename=filename)
        return {"book": result}


@router.delete("/novels/{book_id}")
async def remove_import(book_id: str, request: Request):
    async with get_db() as db:
        try:
            await delete_user_book(db, request.state.user_id, book_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Book not found")
        except PermissionError:
            raise HTTPException(status_code=403, detail="无法删除内置书籍或不属于你的导入书")
        return {"ok": True}


@router.get("/novels/{book_id}")
async def novel(book_id: str, request: Request):
    async with get_db() as db:
        row = await _get_visible_book(db, book_id, request.state.user_id)
        if not row:
            raise HTTPException(status_code=404, detail="Book not found")
        return dict(row)


@router.get("/novels/{book_id}/chapters")
async def chapters(book_id: str, request: Request):
    async with get_db() as db:
        if not await _get_visible_book(db, book_id, request.state.user_id):
            raise HTTPException(status_code=404, detail="Book not found")
        cursor = await db.execute("SELECT chapter_id,book_id,chapter_index,title,word_count,created_at_utc,updated_at_utc FROM novel_chapters WHERE book_id=? ORDER BY chapter_index", (book_id,))
        return {"chapters": [dict(row) for row in await cursor.fetchall()]}


@router.get("/novels/{book_id}/chapters/{chapter_id}")
async def chapter(book_id: str, chapter_id: str, request: Request):
    async with get_db() as db:
        if not await _get_visible_book(db, book_id, request.state.user_id):
            raise HTTPException(status_code=404, detail="Book not found")
        cursor = await db.execute("SELECT * FROM novel_chapters WHERE book_id=? AND chapter_id=?", (book_id, chapter_id))
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Chapter not found")
        return dict(row)


@router.get("/novels/{book_id}/recap")
async def recap(book_id: str, request: Request):
    async with get_db() as db:
        if not await _get_visible_book(db, book_id, request.state.user_id):
            raise HTTPException(status_code=404, detail="Book not found")
        return await reading_recap(db, user_id=request.state.user_id, book_id=book_id)


@router.get("/novels/{book_id}/progress")
async def progress(book_id: str, request: Request):
    async with get_db() as db:
        if not await _get_visible_book(db, book_id, request.state.user_id):
            raise HTTPException(status_code=404, detail="Book not found")
        cursor = await db.execute("SELECT * FROM novel_progress WHERE user_id=? AND book_id=?", (request.state.user_id, book_id))
        row = await cursor.fetchone()
        return {"progress": dict(row) if row else None}


@router.put("/novels/{book_id}/progress")
async def update_progress(book_id: str, body: NovelProgressRequest, request: Request):
    async with get_db() as db:
        try:
            return await save_progress(
                db, user_id=request.state.user_id, book_id=book_id, chapter_id=body.chapter_id,
                position=body.position, percent=body.percent, content_version=body.content_version,
                client_updated_at_utc=body.client_updated_at_utc, request_id=body.request_id,
            )
        except KeyError:
            raise HTTPException(status_code=404, detail="Book not found")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))


@router.post("/novels/{book_id}/shelf")
async def shelf_add(book_id: str, request: Request):
    async with get_db() as db:
        if not await _get_visible_book(db, book_id, request.state.user_id):
            raise HTTPException(status_code=404, detail="Book not found")
        await db.execute("INSERT INTO novel_shelves(user_id,book_id,added_at_utc,updated_at_utc) VALUES(?,?,?,?) ON CONFLICT(user_id,book_id) DO UPDATE SET updated_at_utc=excluded.updated_at_utc", (request.state.user_id, book_id, utc_iso(), utc_iso()))
        await db.commit()
        return {"ok": True}


@router.delete("/novels/{book_id}/shelf")
async def shelf_remove(book_id: str, request: Request):
    async with get_db() as db:
        await db.execute("DELETE FROM novel_shelves WHERE user_id=? AND book_id=?", (request.state.user_id, book_id))
        await db.commit()
        return {"ok": True}


@router.get("/settings")
async def leisure_settings(request: Request):
    async with get_db() as db:
        cursor = await db.execute("SELECT * FROM leisure_settings WHERE user_id=?", (request.state.user_id,))
        row = await cursor.fetchone()
        if not row:
            await db.execute("INSERT INTO leisure_settings(user_id,updated_at_utc) VALUES(?,?)", (request.state.user_id, utc_iso()))
            await db.commit()
            cursor = await db.execute("SELECT * FROM leisure_settings WHERE user_id=?", (request.state.user_id,))
            row = await cursor.fetchone()
        return dict(row)


@router.put("/settings")
async def update_leisure_settings(body: LeisureSettingsRequest, request: Request):
    async with get_db() as db:
        await db.execute("INSERT INTO leisure_settings(user_id,pet_interaction_enabled,interaction_frequency,save_progress_enabled,privacy_level,updated_at_utc) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pet_interaction_enabled=excluded.pet_interaction_enabled,interaction_frequency=excluded.interaction_frequency,save_progress_enabled=excluded.save_progress_enabled,privacy_level=excluded.privacy_level,updated_at_utc=excluded.updated_at_utc", (request.state.user_id, int(body.pet_interaction_enabled), body.interaction_frequency, int(body.save_progress_enabled), body.privacy_level, utc_iso()))
        await db.commit()
        cursor = await db.execute("SELECT * FROM leisure_settings WHERE user_id=?", (request.state.user_id,))
        return dict(await cursor.fetchone())
