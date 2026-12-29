from pydantic import BaseModel, Field
from typing import Optional, List, Literal, Dict, Any
from datetime import datetime


class UserCreateRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=100)
    nickname: Optional[str] = Field(None, max_length=20)


class SessionCreateRequest(BaseModel):
    # user_id 仅保留向后兼容，真实身份以 request.state.user_id（X-User-Id 头）为准
    # 请求体中的 user_id 若存在则被忽略，防止身份伪造
    user_id: Optional[str] = Field(None, min_length=1, max_length=100)
    pet_type: str
    nickname: Optional[str] = Field(None, max_length=20)
    custom_pet_id: Optional[str] = None  # 自定义宠物ID


class SessionResponse(BaseModel):
    session_id: str
    pet_type: str
    welcome_message: Optional[dict] = None
    intimacy: int
    is_existing: bool = False


class ChatRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=2000)


class ChatResponse(BaseModel):
    reply: str
    emotion_tag: str
    intimacy: int
    total_chats: int
    schedule_extracted: Optional[dict] = None
    memory_compressed: bool = False
    daily_share: Optional[dict] = None  # 日常分享消息（约33%概率触发）
    user_profile_updated: bool = False  # 用户画像是否更新
    action: Optional[Dict[str, Any]] = None  # 仅由本地指令生成，历史消息不重放


class MessageResponse(BaseModel):
    message_id: str
    role: str
    content: str
    emotion_tag: Optional[str] = None
    is_proactive: bool = False
    created_at: datetime
    seq: Optional[int] = None


class MessageListResponse(BaseModel):
    messages: List[MessageResponse]
    total: int
    next_cursor: Optional[int] = None


class SimulateTimeRequest(BaseModel):
    mode: str


class SimulateTimeResponse(BaseModel):
    proactive_message: Optional[dict] = None
    pet_status: str
    schedule_reminder: Optional[dict] = None


class MemoryPanelResponse(BaseModel):
    intimacy: int
    intimacy_level: str
    total_chats: int
    long_term_memories: List[dict]
    recent_messages_count: int
    user_profile: dict
    memories: List[dict] = Field(default_factory=list)
    next_cursor: Optional[int] = None


class MemoryEditRequest(BaseModel):
    value: Optional[str] = Field(None, min_length=1, max_length=4000)
    scope: Optional[Literal['user', 'pet']] = None
    pinned: Optional[bool] = None


class PetStatusResponse(BaseModel):
    status: str
    status_label: str
    status_reason: str
    today_interactions: int
    companion_minutes_today: int
    consecutive_days: int
    intimacy: int
    intimacy_level: str
    total_chats: int
    mood_tendency: Optional[str] = None
    last_interaction_at: Optional[str] = None


class UserProfileResponse(BaseModel):
    region: Optional[str] = None
    identity: Optional[str] = None
    interests: Optional[List[str]] = None
    extra_info: Optional[dict] = None


class UserProfileUpdateRequest(BaseModel):
    region: Optional[str] = Field(None, max_length=100)
    identity: Optional[str] = Field(None, max_length=50)
    interests: Optional[str] = Field(None, max_length=500)
    occupation: Optional[str] = Field(None, max_length=100)
    personality_hint: Optional[str] = Field(None, max_length=100)
    active_hours: Optional[str] = Field(None, max_length=100)
    mood_tendency: Optional[str] = Field(None, max_length=100)
    extra_info: Optional[str] = Field(None, max_length=500)


class ErrorResponse(BaseModel):
    error_code: str
    message: str


# ============ 主动陪伴 ============

class ClientIdleState(BaseModel):
    """桌面上报的空闲状态（可选）：连续未空闲分钟数是久坐/喝水/睡觉提醒的依据。"""
    idle_seconds: int = Field(0, ge=0, le=10**8)
    active_streak_minutes: int = Field(0, ge=0, le=10**7)


class ProactiveClaimRequest(BaseModel):
    session_id: str = Field(..., min_length=1, max_length=64)
    timezone: str = Field("Asia/Shanghai", min_length=1, max_length=64)
    client_id: str = Field(..., min_length=1, max_length=128)
    idle_state: Optional[ClientIdleState] = None  # 桌面可选上报；缺省时跳过对应事件源


class ProactiveActionRequest(BaseModel):
    action: Literal["acknowledge", "snooze_10m", "snooze_1h", "complete", "dismiss", "disable_source_type"]
    claim_token: Optional[str] = Field(None, max_length=128)
    resolution_summary: Optional[str] = Field(None, max_length=500)


class ProactiveReceiptRequest(BaseModel):
    claim_token: Optional[str] = Field(None, max_length=128)


class ProactiveSettingsRequest(BaseModel):
    enabled: bool = True
    timezone: str = Field("Asia/Shanghai", min_length=1, max_length=64)
    timezone_policy: Literal["fixed_instant", "fixed_local"] = "fixed_instant"
    quiet_start: str = Field("23:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    quiet_end: str = Field("08:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    max_general_per_day: int = Field(1, ge=0, le=20)
    min_interval_minutes: int = Field(120, ge=0, le=10080)
    schedule_enabled: bool = True
    concern_enabled: bool = True
    emotion_followup_enabled: bool = False
    inactivity_enabled: bool = True
    pet_initiated_enabled: bool = True
    sedentary_enabled: bool = True
    hydration_enabled: bool = True
    sleep_enabled: bool = True
    learning_enabled: bool = True
    weather_enabled: bool = True
    privacy_level: Literal["generic", "topic"] = "generic"


# ============ 天气穿衣建议 ============

class WeatherOutfitRequest(BaseModel):
    city: Optional[str] = Field(None, min_length=1, max_length=50)  # 缺省时读用户画像 region


class WeatherOutfitResponse(BaseModel):
    city: str
    date: str  # 预报目标日（明天），本地日期
    weather: Dict[str, Any]
    advice: str


class ScheduleCreateRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=200)
    scheduled_at: Optional[datetime] = None
    scheduled_at_utc: Optional[datetime] = None
    timezone: str = Field("Asia/Shanghai", min_length=1, max_length=64)
    reminder_offset_minutes: int = Field(0, ge=0, le=10080)
    origin: Literal["chat_explicit", "chat_inferred", "manual", "calendar"] = "manual"


class ScheduleUpdateRequest(BaseModel):
    content: Optional[str] = Field(None, min_length=1, max_length=200)
    scheduled_at: Optional[datetime] = None
    scheduled_at_utc: Optional[datetime] = None
    timezone: Optional[str] = Field(None, max_length=64)
    status: Optional[Literal["pending", "completed", "cancelled", "needs_confirmation"]] = None
    reminder_offset_minutes: Optional[int] = Field(None, ge=0, le=10080)


class ScheduleCandidateConfirmRequest(BaseModel):
    scheduled_at: datetime
    timezone: Optional[str] = None


class ConcernCreateRequest(BaseModel):
    kind: Literal["future_event", "emotion", "unresolved_topic"]
    subject: str = Field(..., min_length=1, max_length=120)
    summary: str = Field("", max_length=500)
    sensitivity: Literal["low", "medium", "high"] = "low"
    consent_state: Literal["explicit", "confirmed", "pending", "denied"] = "pending"
    next_followup_at_utc: Optional[datetime] = None
    max_followups: int = Field(1, ge=0, le=5)


class ConcernUpdateRequest(BaseModel):
    subject: Optional[str] = Field(None, min_length=1, max_length=120)
    summary: Optional[str] = Field(None, max_length=500)
    next_followup_at_utc: Optional[datetime] = None
    status: Optional[Literal["draft", "active", "snoozed", "resolved", "dismissed", "expired"]] = None
    resolution_summary: Optional[str] = Field(None, max_length=500)


# ============ 摸鱼中心 ============

class LeisureSessionCreateRequest(BaseModel):
    module_id: str = Field(..., min_length=1, max_length=100)
    content_ref_id: Optional[str] = Field(None, max_length=100)


class NovelProgressRequest(BaseModel):
    chapter_id: Optional[str] = None
    position: int = Field(0, ge=0)
    percent: float = Field(..., ge=0, le=1)
    content_version: str = Field(..., min_length=1, max_length=32)
    client_updated_at_utc: datetime
    request_id: str = Field(..., min_length=1, max_length=128)


class LeisureSettingsRequest(BaseModel):
    pet_interaction_enabled: bool = True
    interaction_frequency: Literal["low", "normal", "high"] = "normal"
    save_progress_enabled: bool = True
    privacy_level: Literal["private", "generic"] = "private"


class NovelImportResponse(BaseModel):
    book_id: str
    title: str
    author: str
    chapter_count: int
    source_format: str
    source_filename: str = ""
    owner_user_id: str
    content_source: str = "user"


# ============ 自定义宠物相关 Schema ============

class CustomPetConfigRequest(BaseModel):
    """自定义宠物配置请求"""
    pet_name: str = Field(..., min_length=1, max_length=8)
    pet_type: str  # 宠物类型: dog/cat/hamster/panda/tiger/lion/snake/cheetah/deer/lamb/pig/horse等
    personality_tags: List[str]  # 性格标签列表
    catchphrase: Optional[str] = Field(None, max_length=20)
    special_habits: Optional[str] = Field(None, max_length=200)
    avatar_url: Optional[str] = None  # 自定义头像URL（base64）


class CustomPetPreviewRequest(BaseModel):
    """自定义宠物预览请求"""
    pet_name: str = Field(..., min_length=1, max_length=8)
    pet_type: str
    personality_tags: List[str]
    catchphrase: Optional[str] = Field(None, max_length=20)
    special_habits: Optional[str] = Field(None, max_length=200)


class CustomPetPreviewResponse(BaseModel):
    """自定义宠物预览响应"""
    system_prompt: str  # 生成的完整 System Prompt
    pet_name: str
    pet_type: str
    personality_tags: List[str]
    catchphrase: str
    special_habits: Optional[str] = None
    welcome_messages: List[str]  # 欢迎语列表


class CustomPetCreateRequest(BaseModel):
    """创建自定义宠物请求"""
    pet_name: str = Field(..., min_length=1, max_length=8)
    pet_type: str
    personality_tags: List[str]
    catchphrase: Optional[str] = Field(None, max_length=20)
    special_habits: Optional[str] = Field(None, max_length=200)
    avatar_url: Optional[str] = None


class CustomPetResponse(BaseModel):
    """自定义宠物响应"""
    pet_id: str
    pet_name: str
    pet_type: str
    personality_tags: List[str]
    catchphrase: str
    special_habits: Optional[str] = None
    avatar_url: Optional[str] = None
    system_prompt: str
    created_at: datetime


class PetTemplateResponse(BaseModel):
    """宠物模板响应"""
    pet_type: str
    pet_name: str
    personality_tags: List[str]
    is_preset: bool


class PetTemplateListResponse(BaseModel):
    """宠物模板列表响应"""
    presets: List[PetTemplateResponse]  # 预置宠物列表
    customs: List[PetTemplateResponse]  # 用户自定义宠物列表
