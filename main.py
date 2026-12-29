import sys
import os


def _resource_root() -> str:
    """Return bundled resources under PyInstaller, or the source root in dev."""
    return getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))


APP_ROOT = _resource_root()
sys.path.insert(0, APP_ROOT)

# Workaround: starlette.Config 在 Windows 默认用 GBK 编码打开 .env 文件，
# 如果 .env 包含中文注释会抛出 UnicodeDecodeError。猴子补丁强制使用 UTF-8。
import starlette.config as _sc
_raw_read_file = _sc.Config._read_file
def _utf8_read_file(self, file_name):
    file_values = {}
    with open(file_name, encoding="utf-8") as input_file:
        for line in input_file.readlines():
            line = line.strip()
            if "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip().strip("\"'")
                file_values[key] = value
    return file_values
_sc.Config._read_file = _utf8_read_file

from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
from backend.database import init_database
from backend.routers import sessions_router, chat_router, proactive_router, schedules_router, concerns_router, leisure_router, weather_router
from backend.routers.custom_pets import router as custom_pets_router
from backend.routers.visits import router as visits_router
from backend.routers.learning import router as learning_router
from backend.routers.memories import router as memories_router
from backend.routers.errands import router as errands_router
from backend.routers.life import router as life_router
from backend.routers.stories import router as stories_router
from backend.routers.planner import router as planner_router
from backend.routers.briefing import router as briefing_router
from backend.routers.users import router as users_router
from backend.auth import AuthMiddleware
from backend.config import settings
from backend.logging_config import get_logger
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

logger = get_logger("main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_database()
    from backend.services.memory_worker import memory_worker
    from backend.services.errand_worker import errand_worker
    await memory_worker.start()
    await errand_worker.start()
    logger.info("Database initialized")
    try:
        yield
    finally:
        await errand_worker.stop()
        await memory_worker.stop()
        logger.info("Application shutdown")


app = FastAPI(
    title="QAgent Pet API",
    description="QQ智能宠物伴侣 Agent API",
    version="1.0.0",
    lifespan=lifespan
)

origins = [o.strip() for o in settings.CORS_ORIGINS.split(",") if o.strip()]
if "*" in origins:
    logger.warning("CORS_ORIGINS contains wildcard '*' -- all origins are allowed. Set specific domains in production.")
# Electron's file:// panel sends an unauthenticated OPTIONS preflight.
# Handle it in CORS first. Actual API calls still go through AuthMiddleware.
app.add_middleware(AuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "X-User-Id"],
)


# 请求体大小限制（1MB）；小说导入路径单独豁免，上限由路由层控制
class MaxBodySizeMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path.endswith("/novels/import"):
            return await call_next(request)
        content_length = request.headers.get("content-length")
        if content_length and int(content_length) > 1024 * 1024:  # 1MB
            return JSONResponse(status_code=413, content={"detail": "Request too large"})
        return await call_next(request)

app.add_middleware(MaxBodySizeMiddleware)

# 速率限制
limiter = Limiter(key_func=get_remote_address, storage_uri="memory://")
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.include_router(sessions_router)
app.include_router(chat_router)
app.include_router(custom_pets_router)
app.include_router(visits_router)
app.include_router(learning_router)
app.include_router(proactive_router)
app.include_router(schedules_router)
app.include_router(concerns_router)
app.include_router(leisure_router)
app.include_router(weather_router)
app.include_router(memories_router)
app.include_router(errands_router)
app.include_router(life_router)
app.include_router(stories_router)
app.include_router(planner_router)
app.include_router(briefing_router)
app.include_router(users_router)

# 纯桌面端：不再对外托管 web 前端，仅保留本地 API 服务
@app.get("/health")
async def health():
    return {"status": "healthy", "app": "qagent-pet", "version": "2.0.0"}



if __name__ == "__main__":
    import uvicorn
    from backend.config import settings
    # 纯桌面端：仅监听本机回环地址，不对局域网/公网开放
    uvicorn.run(app, host="127.0.0.1", port=settings.PORT)
