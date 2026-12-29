"""Display profile for the current local account."""

import base64
import binascii
import re
import struct
import zlib
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.database import get_db

router = APIRouter(prefix="/api/users", tags=["users"])

DEFAULT_NICKNAME = "主人"
PNG_DATA_PREFIX = "data:image/png;base64,"
MAX_AVATAR_SIDE = 256
MAX_AVATAR_LENGTH = 400_000


class DisplayProfile(BaseModel):
    nickname: str = DEFAULT_NICKNAME
    avatar_url: Optional[str] = None


def _valid_avatar_png(image: bytes) -> bool:
    if len(image) < 33 or image[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        return False
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", image, 16)
    channels = {0: 1, 2: 3, 4: 2, 6: 4}.get(color)
    if (not 1 <= width <= MAX_AVATAR_SIDE or not 1 <= height <= MAX_AVATAR_SIDE
            or not channels or depth != 8 or compression or filtering or interlace):
        return False

    # Canvas outputs an 8-bit, non-interlaced PNG. Validate the chunk framing
    # and bound decompression by the exact scanline size declared in IHDR.
    position = 8
    compressed = bytearray()
    while position + 12 <= len(image):
        length, kind = struct.unpack_from(">I4s", image, position)
        end = position + 8 + length
        if end + 4 > len(image) or zlib.crc32(image[position + 4:end]) != struct.unpack_from(">I", image, end)[0]:
            return False
        if kind == b"IDAT":
            compressed.extend(image[position + 8:end])
        position = end + 4
        if kind == b"IEND":
            if length or position != len(image):
                return False
            break
    else:
        return False

    scanline = width * channels + 1
    expected_size = scanline * height
    decoder = zlib.decompressobj()
    try:
        pixels = decoder.decompress(compressed, expected_size + 1)
    except zlib.error:
        return False
    return (decoder.eof and not decoder.unused_data and len(pixels) == expected_size
            and all(filter_type <= 4 for filter_type in pixels[::scanline]))


class DisplayProfilePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    nickname: Optional[str] = None
    avatar_url: Optional[str] = Field(default=None, max_length=MAX_AVATAR_LENGTH)

    @field_validator("nickname")
    @classmethod
    def validate_nickname(cls, value: Optional[str]) -> str:
        nickname = value.strip() if value is not None else ""
        if not 1 <= len(nickname) <= 20 or re.search(r"[\x00-\x1f\x7f-\x9f]", nickname):
            raise ValueError("用户名须为 1 到 20 个字符")
        return nickname

    @field_validator("avatar_url")
    @classmethod
    def validate_avatar(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        if value.startswith(PNG_DATA_PREFIX):
            try:
                payload = base64.b64decode(value[len(PNG_DATA_PREFIX):], validate=True)
            except (binascii.Error, ValueError):
                pass
            else:
                if _valid_avatar_png(payload):
                    return value
        raise ValueError("头像必须是有效的 PNG 图片，尺寸不超过 256 × 256")


async def _read_profile(db, user_id: str) -> Optional[DisplayProfile]:
    async with db.execute("SELECT nickname, avatar_url FROM users WHERE user_id = ?", (user_id,)) as cursor:
        row = await cursor.fetchone()
    if row is None:
        return None
    return DisplayProfile(nickname=row["nickname"].strip() or DEFAULT_NICKNAME, avatar_url=row["avatar_url"])


@router.get("/me", response_model=DisplayProfile)
async def get_display_profile(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    async with get_db() as db:
        return await _read_profile(db, request.state.user_id) or DisplayProfile()


@router.patch("/me", response_model=DisplayProfile)
async def update_display_profile(body: DisplayProfilePatch, request: Request):
    if not body.model_fields_set:
        raise HTTPException(status_code=422, detail="请提供要修改的个人资料")
    user_id = request.state.user_id
    async with get_db() as db:
        await db.execute(
            """UPDATE users
                  SET nickname = COALESCE(?, nickname),
                      avatar_url = CASE WHEN ? THEN ? ELSE avatar_url END,
                      updated_at = CURRENT_TIMESTAMP
                WHERE user_id = ?""",
            (body.nickname, "avatar_url" in body.model_fields_set, body.avatar_url, user_id),
        )
        profile = await _read_profile(db, user_id)
        if profile is None:
            raise HTTPException(status_code=404, detail="找不到当前用户的个人资料")
        await db.commit()
    return profile
