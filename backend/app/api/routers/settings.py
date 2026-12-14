# -*- coding: utf-8 -*-
"""
Settings Router - 用户设置 API。
"""

import json
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.tools.permission_metadata import (
    SETTING_KEY_AGENT_BYPASS_TOOL_APPROVAL,
    SETTING_KEY_AGENT_TOOL_PERMISSIONS,
    get_default_agent_tool_permissions,
)
from app.agent_runtime.tools.impls.web_search.config import (
    WebSearchSettings,
    load_web_search_config,
    save_web_search_config,
)
from app.agent_runtime.tools.impls.web_search.result_filter import normalize_domain_filters
from app.agent_runtime.tools.impls.web_search.providers import (
    list_provider_metadata,
    list_provider_names,
)
from app.agent_runtime.context.processors.compress import (
    SETTING_KEY_COMPRESS_SYSTEM_PROMPTS,
)
from app.agent_runtime.session_activity import has_active_agent_sessions
from app.telemetry import SETTING_KEY_TELEMETRY_ENABLED, set_telemetry_enabled
from app.api.agent_settings_lock import require_agent_settings_unlocked
from app.api.schemas.setting import (
    AgentSettingsLockResponse,
    AgentToolPermissionItem,
    AuditDetailsStorageResponse,
    ClearAuditDetailsResponse,
    ThemeConfig,
    SettingsResponse,
    SettingsUpdateRequest,
    WebSearchProviderInfo,
    WebSearchSettingsResponse,
    WebSearchSettingsUpdateRequest,
)
from app.audit.queue import (
    AUDIT_DETAILS_PERSISTENCE_SETTING_KEY,
    set_audit_details_persistence,
)
from app.audit.repo import LLMAuditLogRepo
from app.memory.summary_config import (
    DEFAULT_SUMMARY_AUTO_GENERATE_CHAPTER,
    DEFAULT_SUMMARY_AUTO_GENERATE_LONG_TERM,
    DEFAULT_SUMMARY_BATCH_SIZE,
    DEFAULT_SUMMARY_CHAPTER_TARGET_LENGTH,
    DEFAULT_SUMMARY_LONG_TERM_INTERVAL,
    DEFAULT_SUMMARY_LONG_TERM_TARGET_LENGTH,
    DEFAULT_SUMMARY_MIN_CHAPTER_WORD_COUNT,
    SETTING_KEY_SUMMARY_MODEL_REASONING_EFFORT,
    DEFAULT_SUMMARY_MODEL,
    SETTING_KEY_SUMMARY_AUTO_GENERATE_CHAPTER,
    SETTING_KEY_SUMMARY_AUTO_GENERATE_LONG_TERM,
    SETTING_KEY_SUMMARY_BATCH_SIZE,
    SETTING_KEY_SUMMARY_CHAPTER_TARGET_LENGTH,
    SETTING_KEY_SUMMARY_LONG_TERM_INTERVAL,
    SETTING_KEY_SUMMARY_LONG_TERM_TARGET_LENGTH,
    SETTING_KEY_SUMMARY_MIN_CHAPTER_WORD_COUNT,
    SETTING_KEY_SUMMARY_MODEL,
    parse_summary_settings,
)
from app.agent_runtime.context.settings import parse_context_settings
from app.agent_runtime.timeout_settings import parse_agent_timeout_settings
from app.models.clients.model_params import (
    DEFAULT_REASONING_EFFORT,
    ReasoningEffort,
    normalize_reasoning_effort,
)
from app.memory.chapter.summary_service import invalidate_all_long_term_summaries
from app.retrieval.chapter_index import (
    DEFAULT_INDEX_AUTO_STRATEGY,
    DEFAULT_INDEX_CHUNK_OVERLAP,
    DEFAULT_INDEX_CHUNK_SIZE,
    DEFAULT_INDEX_MODE,
    DEFAULT_INDEX_RERANK_ENABLED,
    DEFAULT_INDEX_RERANK_MODEL,
    SETTING_KEY_INDEX_AUTO_STRATEGY,
    SETTING_KEY_INDEX_CHUNK_OVERLAP,
    SETTING_KEY_INDEX_CHUNK_SIZE,
    SETTING_KEY_INDEX_ENABLED_PROJECTS,
    SETTING_KEY_INDEX_MODE,
    SETTING_KEY_INDEX_RERANK_ENABLED,
    SETTING_KEY_DEFAULT_RERANK_MODEL,
    _VALID_INDEX_AUTO_STRATEGIES,
    _VALID_INDEX_MODES,
)
from app.retrieval.index_status import schedule_emit_index_config
from app.storage.database import get_session
from app.storage.repos import (
    retrieval_chapter_index_state_repo,
    retrieval_index_repo,
    setting_repo,
)

router = APIRouter(prefix="/settings", tags=["settings"])

# 设置键名常量
SETTING_KEY_LANGUAGE = "language"
SETTING_KEY_THEME = "theme"
SETTING_KEY_THEME_PRESET = "theme_preset"
SETTING_KEY_LIGHT_THEME_PRESET = "light_theme_preset"
SETTING_KEY_DARK_THEME_PRESET = "dark_theme_preset"
SETTING_KEY_THEME_CONFIG = "theme_config"
SETTING_KEY_FONT_FAMILY = "font_family"
SETTING_KEY_CODE_FONT_FAMILY = "code_font_family"
SETTING_KEY_BASE_FONT_SIZE = "base_font_size"
SETTING_KEY_EDITOR_FONT_SIZE = "editor_font_size"
DEFAULT_BASE_FONT_SIZE = 14
DEFAULT_EDITOR_FONT_SIZE = 16
SETTING_KEY_DEFAULT_MODEL = "default_model"
SETTING_KEY_LIGHT_MODEL = "light_model"
SETTING_KEY_DEFAULT_MODEL_REASONING_EFFORT = "default_model_reasoning_effort"
SETTING_KEY_LIGHT_MODEL_REASONING_EFFORT = "light_model_reasoning_effort"
SETTING_KEY_DEFAULT_EMBEDDING_MODEL = "default_embedding_model"
SETTING_KEY_COMPACTION_MODEL_REASONING_EFFORT = "compaction_model_reasoning_effort"
SETTING_KEY_AUDIT_PERSIST_DETAILS = AUDIT_DETAILS_PERSISTENCE_SETTING_KEY
SETTING_KEY_EDITOR_AUTO_INDENT = "editor_auto_indent"
SETTING_KEY_EDITOR_AUTO_CONVERT_PUNCTUATION = "editor_auto_convert_punctuation"
SETTING_KEY_EDITOR_AUTO_PAIR_SYMBOLS = "editor_auto_pair_symbols"
SETTING_KEY_EDITOR_SHOW_LINE_NUMBERS = "editor_show_line_numbers"
SETTING_KEY_EDITOR_SHOW_MARKDOWN_LINE_NUMBERS = "editor_show_markdown_line_numbers"
SETTING_KEY_NOTIFICATIONS_ENABLED = "notifications_enabled"
SETTING_KEY_NOTIFY_ONLY_WHEN_UNFOCUSED = "notify_only_when_unfocused"
SETTING_KEY_AGENT_PROCESS_DISPLAY_MODE = "agent_process_display_mode"
NOTIFICATION_EVENT_KEYS = (
    "notify_on_completion", "notify_on_approval", "notify_on_question", "notify_on_error",
)
# 默认值
DEFAULT_SETTINGS = {
    "human_ai_collaboration": "true",
    SETTING_KEY_LANGUAGE: "zh-CN",
    SETTING_KEY_THEME: "light",
    SETTING_KEY_THEME_PRESET: "classic",
    SETTING_KEY_LIGHT_THEME_PRESET: "classic",
    SETTING_KEY_DARK_THEME_PRESET: "classic",
    SETTING_KEY_THEME_CONFIG: ThemeConfig().model_dump_json(exclude_none=True),
    SETTING_KEY_FONT_FAMILY: "system-ui",
    SETTING_KEY_CODE_FONT_FAMILY: "ui-monospace",
    SETTING_KEY_BASE_FONT_SIZE: "14",
    SETTING_KEY_EDITOR_FONT_SIZE: "16",
    SETTING_KEY_DEFAULT_MODEL: "",
    SETTING_KEY_LIGHT_MODEL: "",
    SETTING_KEY_DEFAULT_MODEL_REASONING_EFFORT: DEFAULT_REASONING_EFFORT,
    SETTING_KEY_LIGHT_MODEL_REASONING_EFFORT: DEFAULT_REASONING_EFFORT,
    SETTING_KEY_SUMMARY_MODEL: DEFAULT_SUMMARY_MODEL,
    SETTING_KEY_SUMMARY_MODEL_REASONING_EFFORT: DEFAULT_REASONING_EFFORT,
    SETTING_KEY_SUMMARY_AUTO_GENERATE_CHAPTER: json.dumps(
        DEFAULT_SUMMARY_AUTO_GENERATE_CHAPTER,
        ensure_ascii=False,
    ),
    SETTING_KEY_SUMMARY_AUTO_GENERATE_LONG_TERM: json.dumps(
        DEFAULT_SUMMARY_AUTO_GENERATE_LONG_TERM,
        ensure_ascii=False,
    ),
    SETTING_KEY_SUMMARY_MIN_CHAPTER_WORD_COUNT: str(DEFAULT_SUMMARY_MIN_CHAPTER_WORD_COUNT),
    SETTING_KEY_SUMMARY_BATCH_SIZE: str(DEFAULT_SUMMARY_BATCH_SIZE),
    SETTING_KEY_SUMMARY_LONG_TERM_INTERVAL: str(DEFAULT_SUMMARY_LONG_TERM_INTERVAL),
    SETTING_KEY_SUMMARY_CHAPTER_TARGET_LENGTH: str(DEFAULT_SUMMARY_CHAPTER_TARGET_LENGTH),
    SETTING_KEY_SUMMARY_LONG_TERM_TARGET_LENGTH: str(DEFAULT_SUMMARY_LONG_TERM_TARGET_LENGTH),
    SETTING_KEY_DEFAULT_EMBEDDING_MODEL: "",
    SETTING_KEY_INDEX_MODE: DEFAULT_INDEX_MODE,
    SETTING_KEY_INDEX_ENABLED_PROJECTS: "[]",
    SETTING_KEY_INDEX_CHUNK_SIZE: str(DEFAULT_INDEX_CHUNK_SIZE),
    SETTING_KEY_INDEX_CHUNK_OVERLAP: str(DEFAULT_INDEX_CHUNK_OVERLAP),
    SETTING_KEY_INDEX_AUTO_STRATEGY: DEFAULT_INDEX_AUTO_STRATEGY,
    SETTING_KEY_INDEX_RERANK_ENABLED: json.dumps(
        DEFAULT_INDEX_RERANK_ENABLED, ensure_ascii=False
    ),
    SETTING_KEY_DEFAULT_RERANK_MODEL: DEFAULT_INDEX_RERANK_MODEL,
    SETTING_KEY_AGENT_BYPASS_TOOL_APPROVAL: "false",
    SETTING_KEY_NOTIFICATIONS_ENABLED: "false",
    SETTING_KEY_AGENT_PROCESS_DISPLAY_MODE: "standard",
    SETTING_KEY_NOTIFY_ONLY_WHEN_UNFOCUSED: "true",
    **{key: "true" for key in NOTIFICATION_EVENT_KEYS},
    SETTING_KEY_AGENT_TOOL_PERMISSIONS: "[]",
    SETTING_KEY_COMPACTION_MODEL_REASONING_EFFORT: DEFAULT_REASONING_EFFORT,
    SETTING_KEY_AUDIT_PERSIST_DETAILS: "false",
    SETTING_KEY_COMPRESS_SYSTEM_PROMPTS: "false",
    SETTING_KEY_TELEMETRY_ENABLED: "true",
    SETTING_KEY_EDITOR_AUTO_INDENT: "true",
    SETTING_KEY_EDITOR_AUTO_CONVERT_PUNCTUATION: "false",
    SETTING_KEY_EDITOR_AUTO_PAIR_SYMBOLS: "false",
    SETTING_KEY_EDITOR_SHOW_LINE_NUMBERS: "false",
    SETTING_KEY_EDITOR_SHOW_MARKDOWN_LINE_NUMBERS: "false",
}


@router.get(
    "/agent-session-lock",
    response_model=AgentSettingsLockResponse,
    summary="获取 Agent 会话设置锁定状态",
)
async def get_agent_settings_lock(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AgentSettingsLockResponse:
    return AgentSettingsLockResponse(
        is_locked=await has_active_agent_sessions(session),
    )


def _parse_agent_tool_permissions(raw_value: str) -> list[AgentToolPermissionItem]:
    if not raw_value:
        return []

    try:
        payload = json.loads(raw_value)
    except json.JSONDecodeError:
        logger.warning("agent_tool_permissions 配置不是合法 JSON，已回退为空列表")
        return []

    if not isinstance(payload, list):
        logger.warning("agent_tool_permissions 配置不是列表，已回退为空列表")
        return []

    result: list[AgentToolPermissionItem] = []
    for item in payload:
        try:
            result.append(AgentToolPermissionItem.model_validate(item))
        except Exception:
            logger.warning("agent_tool_permissions 存在非法项，已跳过")
    return result


def _parse_bool_setting(raw_value: str | None, *, default: bool = False) -> bool:
    if raw_value is None or raw_value == "":
        return default

    try:
        parsed = json.loads(raw_value)
    except json.JSONDecodeError:
        normalized = raw_value.strip().lower()
        if normalized in {"true", "1", "yes", "on"}:
            return True
        if normalized in {"false", "0", "no", "off"}:
            return False
        logger.warning("布尔设置值非法，已回退到默认值")
        return default

    if isinstance(parsed, bool):
        return parsed
    if isinstance(parsed, (int, float)):
        return bool(parsed)

    logger.warning("布尔设置值类型非法，已回退到默认值")
    return default


def _parse_theme_config(raw_value: str | None) -> ThemeConfig:
    if raw_value is None or raw_value == "":
        return ThemeConfig()

    try:
        return ThemeConfig.model_validate(json.loads(raw_value))
    except (TypeError, ValueError, json.JSONDecodeError):
        logger.warning("theme_config 配置非法，已回退到默认主题配置")
        return ThemeConfig()


def _merge_default_agent_tool_permissions(
    items: list[AgentToolPermissionItem],
) -> list[AgentToolPermissionItem]:
    default_items = {
        item["tool_name"]: item["mode"] for item in get_default_agent_tool_permissions()
    }
    configured_items = {item.tool_name: item.mode for item in items}

    merged_items = []
    for tool_name, default_mode in default_items.items():
        merged_items.append(
            AgentToolPermissionItem(
                tool_name=tool_name,
                mode=configured_items.get(tool_name, default_mode),
            )
        )
    merged_items.extend(
        AgentToolPermissionItem(tool_name=tool_name, mode=mode)
        for tool_name, mode in configured_items.items()
        if tool_name.startswith("plugin_") and tool_name not in default_items
    )
    return merged_items


def _parse_index_enabled_projects(raw_value: str | None) -> list[str]:
    if not raw_value:
        return []
    try:
        payload = json.loads(raw_value)
    except json.JSONDecodeError:
        return []
    if not isinstance(payload, list):
        return []
    return [item for item in payload if isinstance(item, str) and item]


def _normalize_index_mode(raw_value: str | None) -> str:
    value = (raw_value or "").strip()
    return value if value in _VALID_INDEX_MODES else DEFAULT_INDEX_MODE


def _normalize_index_auto_strategy(raw_value: str | None) -> str:
    value = (raw_value or "").strip()
    return value if value in _VALID_INDEX_AUTO_STRATEGIES else DEFAULT_INDEX_AUTO_STRATEGY


def _parse_int_setting(raw_value: str | None, *, default: int) -> int:
    if raw_value is None or raw_value == "":
        return default
    try:
        return int(raw_value)
    except (TypeError, ValueError):
        return default


def _parse_reasoning_effort_setting(
    raw_value: str | None,
    *,
    default: ReasoningEffort = DEFAULT_REASONING_EFFORT,
) -> ReasoningEffort:
    if raw_value is None:
        return default
    return normalize_reasoning_effort(raw_value, default=default)


@router.get(
    "",
    response_model=SettingsResponse,
    response_model_exclude_none=True,
    summary="获取设置",
)
async def get_settings(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> SettingsResponse:
    """
    获取所有用户设置。

    Args:
        session: 数据库 session。

    Returns:
        当前设置。
    """
    settings_list = await setting_repo.get_all(session)

    # 将设置列表转换为字典
    settings_dict = {s.key: s.value for s in settings_list}
    summary_settings = parse_summary_settings(settings_dict)
    context_settings = parse_context_settings(settings_dict)
    timeout_settings = parse_agent_timeout_settings(settings_dict)
    agent_tool_permissions = _merge_default_agent_tool_permissions(
        _parse_agent_tool_permissions(
            settings_dict.get(
                SETTING_KEY_AGENT_TOOL_PERMISSIONS,
                DEFAULT_SETTINGS[SETTING_KEY_AGENT_TOOL_PERMISSIONS],
            )
        )
    )

    return SettingsResponse(
        human_ai_collaboration=_parse_bool_setting(
            settings_dict.get("human_ai_collaboration", "true"), default=True
        ),
        language=settings_dict.get(SETTING_KEY_LANGUAGE, DEFAULT_SETTINGS[SETTING_KEY_LANGUAGE]),
        theme=settings_dict.get(SETTING_KEY_THEME, DEFAULT_SETTINGS[SETTING_KEY_THEME]),
        theme_preset=settings_dict.get(
            SETTING_KEY_THEME_PRESET, DEFAULT_SETTINGS[SETTING_KEY_THEME_PRESET]
        ),
        light_theme_preset=settings_dict.get(
            SETTING_KEY_LIGHT_THEME_PRESET,
            settings_dict.get(SETTING_KEY_THEME_PRESET, DEFAULT_SETTINGS[SETTING_KEY_LIGHT_THEME_PRESET]),
        ),
        dark_theme_preset=settings_dict.get(
            SETTING_KEY_DARK_THEME_PRESET,
            settings_dict.get(SETTING_KEY_THEME_PRESET, DEFAULT_SETTINGS[SETTING_KEY_DARK_THEME_PRESET]),
        ),
        theme_config=_parse_theme_config(
            settings_dict.get(SETTING_KEY_THEME_CONFIG, DEFAULT_SETTINGS[SETTING_KEY_THEME_CONFIG])
        ),
        font_family=settings_dict.get(
            SETTING_KEY_FONT_FAMILY, DEFAULT_SETTINGS[SETTING_KEY_FONT_FAMILY]
        ),
code_font_family=settings_dict.get(
            SETTING_KEY_CODE_FONT_FAMILY, DEFAULT_SETTINGS[SETTING_KEY_CODE_FONT_FAMILY]
        ),
        base_font_size=_parse_int_setting(
            settings_dict.get(
                SETTING_KEY_BASE_FONT_SIZE,
                DEFAULT_SETTINGS[SETTING_KEY_BASE_FONT_SIZE],
            ),
            default=DEFAULT_BASE_FONT_SIZE,
        ),
        editor_font_size=_parse_int_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_FONT_SIZE,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_FONT_SIZE],
            ),
            default=DEFAULT_EDITOR_FONT_SIZE,
        ),
        default_model=settings_dict.get(
            SETTING_KEY_DEFAULT_MODEL, DEFAULT_SETTINGS[SETTING_KEY_DEFAULT_MODEL]
        ),
        light_model=settings_dict.get(
            SETTING_KEY_LIGHT_MODEL, DEFAULT_SETTINGS[SETTING_KEY_LIGHT_MODEL]
        ),
        default_model_reasoning_effort=_parse_reasoning_effort_setting(
            settings_dict.get(
                SETTING_KEY_DEFAULT_MODEL_REASONING_EFFORT,
                DEFAULT_SETTINGS[SETTING_KEY_DEFAULT_MODEL_REASONING_EFFORT],
            )
        ),
        light_model_reasoning_effort=_parse_reasoning_effort_setting(
            settings_dict.get(
                SETTING_KEY_LIGHT_MODEL_REASONING_EFFORT,
                DEFAULT_SETTINGS[SETTING_KEY_LIGHT_MODEL_REASONING_EFFORT],
            )
        ),
        summary_model=summary_settings.model_id,
        summary_model_reasoning_effort=summary_settings.model_reasoning_effort,
        summary_auto_generate_chapter=summary_settings.auto_generate_chapter,
        summary_auto_generate_long_term=summary_settings.auto_generate_long_term,
        summary_min_chapter_word_count=summary_settings.min_chapter_word_count,
        summary_batch_size=summary_settings.batch_size,
        summary_long_term_interval=summary_settings.long_term_interval,
        summary_chapter_target_length=summary_settings.chapter_target_length,
        summary_long_term_target_length=summary_settings.long_term_target_length,
        default_embedding_model=settings_dict.get(
            SETTING_KEY_DEFAULT_EMBEDDING_MODEL,
            DEFAULT_SETTINGS[SETTING_KEY_DEFAULT_EMBEDDING_MODEL],
        ),
        index_mode=_normalize_index_mode(
            settings_dict.get(
                SETTING_KEY_INDEX_MODE,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_MODE],
            )
        ),
        index_enabled_projects=_parse_index_enabled_projects(
            settings_dict.get(SETTING_KEY_INDEX_ENABLED_PROJECTS)
        ),
        index_chunk_size=_parse_int_setting(
            settings_dict.get(
                SETTING_KEY_INDEX_CHUNK_SIZE,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_CHUNK_SIZE],
            ),
            default=DEFAULT_INDEX_CHUNK_SIZE,
        ),
        index_chunk_overlap=_parse_int_setting(
            settings_dict.get(
                SETTING_KEY_INDEX_CHUNK_OVERLAP,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_CHUNK_OVERLAP],
            ),
            default=DEFAULT_INDEX_CHUNK_OVERLAP,
        ),
        index_auto_strategy=_normalize_index_auto_strategy(
            settings_dict.get(
                SETTING_KEY_INDEX_AUTO_STRATEGY,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_AUTO_STRATEGY],
            )
        ),
        index_rerank_enabled=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_INDEX_RERANK_ENABLED,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_RERANK_ENABLED],
            ),
            default=DEFAULT_INDEX_RERANK_ENABLED,
        ),
        default_rerank_model=settings_dict.get(
            SETTING_KEY_DEFAULT_RERANK_MODEL,
            DEFAULT_SETTINGS[SETTING_KEY_DEFAULT_RERANK_MODEL],
        ),
        agent_bypass_tool_approval=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_AGENT_BYPASS_TOOL_APPROVAL,
                DEFAULT_SETTINGS[SETTING_KEY_AGENT_BYPASS_TOOL_APPROVAL],
            ),
            default=False,
        ),
        agent_tool_permissions=agent_tool_permissions,
        audit_persist_details=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_AUDIT_PERSIST_DETAILS,
                DEFAULT_SETTINGS[SETTING_KEY_AUDIT_PERSIST_DETAILS],
            ),
            default=False,
        ),
        compress_system_prompts=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_COMPRESS_SYSTEM_PROMPTS,
                DEFAULT_SETTINGS[SETTING_KEY_COMPRESS_SYSTEM_PROMPTS],
            ),
            default=False,
        ),
        telemetry_enabled=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_TELEMETRY_ENABLED,
                DEFAULT_SETTINGS[SETTING_KEY_TELEMETRY_ENABLED],
            ),
            default=True,
        ),
        editor_auto_indent=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_AUTO_INDENT,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_AUTO_INDENT],
            ),
            default=True,
        ),
        editor_auto_convert_punctuation=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_AUTO_CONVERT_PUNCTUATION,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_AUTO_CONVERT_PUNCTUATION],
            ),
            default=False,
        ),
        notifications_enabled=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_NOTIFICATIONS_ENABLED,
                DEFAULT_SETTINGS[SETTING_KEY_NOTIFICATIONS_ENABLED],
            ),
            default=False,
        ),
        notify_on_completion=_parse_bool_setting(
            settings_dict.get("notify_on_completion", DEFAULT_SETTINGS["notify_on_completion"]),
            default=True,
        ),
        notify_on_approval=_parse_bool_setting(
            settings_dict.get("notify_on_approval", DEFAULT_SETTINGS["notify_on_approval"]),
            default=True,
        ),
        notify_on_question=_parse_bool_setting(
            settings_dict.get("notify_on_question", DEFAULT_SETTINGS["notify_on_question"]),
            default=True,
        ),
        notify_on_error=_parse_bool_setting(
            settings_dict.get("notify_on_error", DEFAULT_SETTINGS["notify_on_error"]),
            default=True,
        ),
        notify_only_when_unfocused=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_NOTIFY_ONLY_WHEN_UNFOCUSED,
                DEFAULT_SETTINGS[SETTING_KEY_NOTIFY_ONLY_WHEN_UNFOCUSED],
            ),
            default=True,
        ),
        agent_process_display_mode=(
            "detailed"
            if settings_dict.get(SETTING_KEY_AGENT_PROCESS_DISPLAY_MODE) == "detailed"
            else "standard"
        ),
        **{key: getattr(timeout_settings, key) for key in timeout_settings.__dataclass_fields__},
        **{
            key: getattr(context_settings, key)
            for key in context_settings.__dataclass_fields__
        },
        editor_auto_pair_symbols=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_AUTO_PAIR_SYMBOLS,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_AUTO_PAIR_SYMBOLS],
            ),
            default=False,
        ),
        editor_show_line_numbers=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_SHOW_LINE_NUMBERS,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_SHOW_LINE_NUMBERS],
            ),
            default=False,
        ),
        editor_show_markdown_line_numbers=_parse_bool_setting(
            settings_dict.get(
                SETTING_KEY_EDITOR_SHOW_MARKDOWN_LINE_NUMBERS,
                DEFAULT_SETTINGS[SETTING_KEY_EDITOR_SHOW_MARKDOWN_LINE_NUMBERS],
            ),
            default=False,
        ),
    )


@router.put(
    "",
    response_model=SettingsResponse,
    response_model_exclude_none=True,
    status_code=status.HTTP_200_OK,
    summary="更新设置",
)
@router.patch(
    "",
    response_model=SettingsResponse,
    response_model_exclude_none=True,
    status_code=status.HTTP_200_OK,
    summary="更新设置",
)
async def update_settings(
    request: SettingsUpdateRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> SettingsResponse:
    """
    批量更新用户设置。

    Args:
        request: 设置更新请求，只更新非 None 的字段。
        session: 数据库 session。

    Returns:
        更新后的设置。
    """
    is_restricted_update = any(
        value is not None
        for value in (
            request.human_ai_collaboration,
            request.default_model,
            request.light_model,
            request.default_model_reasoning_effort,
            request.light_model_reasoning_effort,
            request.summary_model,
            request.summary_model_reasoning_effort,
            request.default_embedding_model,
            request.index_mode,
            request.index_enabled_projects,
            request.index_chunk_size,
            request.index_chunk_overlap,
            request.index_auto_strategy,
            request.index_rerank_enabled,
            request.default_rerank_model,
            request.compaction_model_reasoning_effort,
        )
    )
    if is_restricted_update:
        await require_agent_settings_unlocked(session)



    settings_list = await setting_repo.get_all(session)
    current_settings = {setting.key: setting.value for setting in settings_list}
    current_summary_settings = parse_summary_settings(current_settings)
    summary_range_changed = (
        request.summary_long_term_interval is not None
        and request.summary_long_term_interval != current_summary_settings.long_term_interval
    )
    if summary_range_changed and not request.confirm_summary_range_invalidation:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "summary_range_invalidation_required",
                "message": "修改摘要区间逻辑会清理所有区间摘要，请确认后继续。",
            },
        )

    # 构建要更新的设置字典
    settings_to_update: dict[str, str] = {}
    index_config_changed = False
    index_contract_changed = False
    next_audit_details_persistence: bool | None = None

    if request.language is not None:
        settings_to_update[SETTING_KEY_LANGUAGE] = request.language
    if request.theme is not None:
        settings_to_update[SETTING_KEY_THEME] = request.theme
    if request.theme_preset is not None:
        settings_to_update[SETTING_KEY_THEME_PRESET] = request.theme_preset
    if request.light_theme_preset is not None:
        settings_to_update[SETTING_KEY_LIGHT_THEME_PRESET] = request.light_theme_preset
    if request.dark_theme_preset is not None:
        settings_to_update[SETTING_KEY_DARK_THEME_PRESET] = request.dark_theme_preset
    if request.theme_config is not None:
        settings_to_update[SETTING_KEY_THEME_CONFIG] = request.theme_config.model_dump_json(
            exclude_none=True
        )
    if request.font_family is not None:
        settings_to_update[SETTING_KEY_FONT_FAMILY] = request.font_family
    if request.code_font_family is not None:
        settings_to_update[SETTING_KEY_CODE_FONT_FAMILY] = request.code_font_family
    if request.base_font_size is not None:
        settings_to_update[SETTING_KEY_BASE_FONT_SIZE] = str(max(1, request.base_font_size))
    if request.editor_font_size is not None:
        settings_to_update[SETTING_KEY_EDITOR_FONT_SIZE] = str(max(1, request.editor_font_size))
    if request.default_model is not None:
        settings_to_update[SETTING_KEY_DEFAULT_MODEL] = request.default_model
    if request.light_model is not None:
        settings_to_update[SETTING_KEY_LIGHT_MODEL] = request.light_model
    if request.default_model_reasoning_effort is not None:
        settings_to_update[SETTING_KEY_DEFAULT_MODEL_REASONING_EFFORT] = (
            normalize_reasoning_effort(request.default_model_reasoning_effort)
        )
    if request.light_model_reasoning_effort is not None:
        settings_to_update[SETTING_KEY_LIGHT_MODEL_REASONING_EFFORT] = (
            normalize_reasoning_effort(request.light_model_reasoning_effort)
        )
    if request.summary_model is not None:
        settings_to_update[SETTING_KEY_SUMMARY_MODEL] = request.summary_model.strip()
    if request.summary_model_reasoning_effort is not None:
        settings_to_update[SETTING_KEY_SUMMARY_MODEL_REASONING_EFFORT] = (
            normalize_reasoning_effort(request.summary_model_reasoning_effort)
        )
    if request.summary_auto_generate_chapter is not None:
        settings_to_update[SETTING_KEY_SUMMARY_AUTO_GENERATE_CHAPTER] = json.dumps(
            request.summary_auto_generate_chapter,
            ensure_ascii=False,
        )
    if request.summary_auto_generate_long_term is not None:
        settings_to_update[SETTING_KEY_SUMMARY_AUTO_GENERATE_LONG_TERM] = json.dumps(
            request.summary_auto_generate_long_term,
            ensure_ascii=False,
        )
    if request.summary_min_chapter_word_count is not None:
        settings_to_update[SETTING_KEY_SUMMARY_MIN_CHAPTER_WORD_COUNT] = str(
            request.summary_min_chapter_word_count
        )
    if request.summary_batch_size is not None:
        settings_to_update[SETTING_KEY_SUMMARY_BATCH_SIZE] = str(request.summary_batch_size)
    if request.summary_long_term_interval is not None:
        settings_to_update[SETTING_KEY_SUMMARY_LONG_TERM_INTERVAL] = str(
            request.summary_long_term_interval
        )
    if request.summary_chapter_target_length is not None:
        settings_to_update[SETTING_KEY_SUMMARY_CHAPTER_TARGET_LENGTH] = str(
            request.summary_chapter_target_length
        )
    if request.summary_long_term_target_length is not None:
        settings_to_update[SETTING_KEY_SUMMARY_LONG_TERM_TARGET_LENGTH] = str(
            request.summary_long_term_target_length
        )
    if request.default_embedding_model is not None:
        old_embedding_model = current_settings.get(
            SETTING_KEY_DEFAULT_EMBEDDING_MODEL,
            DEFAULT_SETTINGS[SETTING_KEY_DEFAULT_EMBEDDING_MODEL],
        )
        if old_embedding_model and old_embedding_model != request.default_embedding_model:
            index_contract_changed = True
        settings_to_update[SETTING_KEY_DEFAULT_EMBEDDING_MODEL] = (
            request.default_embedding_model
        )
        index_config_changed = True
    if request.index_mode is not None:
        new_mode = _normalize_index_mode(request.index_mode)
        old_mode = _normalize_index_mode(
            current_settings.get(
                SETTING_KEY_INDEX_MODE,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_MODE],
            )
        )
        if new_mode != old_mode:
            index_config_changed = True
        settings_to_update[SETTING_KEY_INDEX_MODE] = new_mode
    if request.index_enabled_projects is not None:
        settings_to_update[SETTING_KEY_INDEX_ENABLED_PROJECTS] = json.dumps(
            request.index_enabled_projects,
            ensure_ascii=False,
        )
        index_config_changed = True
    if request.index_chunk_size is not None:
        old_chunk_size = _parse_int_setting(
            current_settings.get(SETTING_KEY_INDEX_CHUNK_SIZE),
            default=DEFAULT_INDEX_CHUNK_SIZE,
        )
        new_chunk_size = max(1, request.index_chunk_size)
        if new_chunk_size != old_chunk_size:
            index_contract_changed = True
            index_config_changed = True
        settings_to_update[SETTING_KEY_INDEX_CHUNK_SIZE] = str(new_chunk_size)
    if request.index_chunk_overlap is not None:
        old_chunk_overlap = _parse_int_setting(
            current_settings.get(SETTING_KEY_INDEX_CHUNK_OVERLAP),
            default=DEFAULT_INDEX_CHUNK_OVERLAP,
        )
        new_chunk_overlap = max(0, request.index_chunk_overlap)
        if new_chunk_overlap != old_chunk_overlap:
            index_contract_changed = True
            index_config_changed = True
        settings_to_update[SETTING_KEY_INDEX_CHUNK_OVERLAP] = str(new_chunk_overlap)
    if request.index_auto_strategy is not None:
        new_strategy = _normalize_index_auto_strategy(request.index_auto_strategy)
        old_strategy = _normalize_index_auto_strategy(
            current_settings.get(
                SETTING_KEY_INDEX_AUTO_STRATEGY,
                DEFAULT_SETTINGS[SETTING_KEY_INDEX_AUTO_STRATEGY],
            )
        )
        if new_strategy != old_strategy:
            index_config_changed = True
        settings_to_update[SETTING_KEY_INDEX_AUTO_STRATEGY] = new_strategy
    if request.index_rerank_enabled is not None:
        settings_to_update[SETTING_KEY_INDEX_RERANK_ENABLED] = json.dumps(
            request.index_rerank_enabled, ensure_ascii=False
        )
        index_config_changed = True
    if request.default_rerank_model is not None:
        settings_to_update[SETTING_KEY_DEFAULT_RERANK_MODEL] = (
            request.default_rerank_model
        )
        index_config_changed = True
    if request.agent_bypass_tool_approval is not None:
        settings_to_update[SETTING_KEY_AGENT_BYPASS_TOOL_APPROVAL] = json.dumps(
            request.agent_bypass_tool_approval,
            ensure_ascii=False,
        )
    if request.notifications_enabled is not None:
        settings_to_update[SETTING_KEY_NOTIFICATIONS_ENABLED] = json.dumps(
            request.notifications_enabled,
        )
    if request.notify_only_when_unfocused is not None:
        settings_to_update[SETTING_KEY_NOTIFY_ONLY_WHEN_UNFOCUSED] = json.dumps(
            request.notify_only_when_unfocused,
        )
    for key in NOTIFICATION_EVENT_KEYS:
        value = getattr(request, key)
        if value is not None:
            settings_to_update[key] = json.dumps(value)
    if request.agent_tool_permissions is not None:
        settings_to_update[SETTING_KEY_AGENT_TOOL_PERMISSIONS] = json.dumps(
            [item.model_dump(mode="json") for item in request.agent_tool_permissions],
            ensure_ascii=False,
        )
    if request.human_ai_collaboration is not None:
        settings_to_update["human_ai_collaboration"] = json.dumps(request.human_ai_collaboration)
    if request.audit_persist_details is not None:
        settings_to_update[SETTING_KEY_AUDIT_PERSIST_DETAILS] = json.dumps(
            request.audit_persist_details,
            ensure_ascii=False,
        )
        next_audit_details_persistence = request.audit_persist_details
    if request.compress_system_prompts is not None:
        settings_to_update[SETTING_KEY_COMPRESS_SYSTEM_PROMPTS] = json.dumps(
            request.compress_system_prompts,
            ensure_ascii=False,
        )
    if request.telemetry_enabled is not None:
        settings_to_update[SETTING_KEY_TELEMETRY_ENABLED] = json.dumps(
            request.telemetry_enabled,
            ensure_ascii=False,
        )
    if request.editor_auto_indent is not None:
        settings_to_update[SETTING_KEY_EDITOR_AUTO_INDENT] = json.dumps(
            request.editor_auto_indent,
            ensure_ascii=False,
        )
    if request.editor_auto_convert_punctuation is not None:
        settings_to_update[SETTING_KEY_EDITOR_AUTO_CONVERT_PUNCTUATION] = json.dumps(
            request.editor_auto_convert_punctuation,
            ensure_ascii=False,
        )
    for key in (
        SETTING_KEY_AGENT_PROCESS_DISPLAY_MODE,
        "llm_connect_timeout", "llm_chunk_timeout", "llm_request_timeout",
        "auto_compact_context", "compaction_model", "compaction_model_reasoning_effort",
        "compaction_trigger_ratio",
        "compaction_tail_token_budget", "compaction_tail_window_ratio",
        "compaction_min_compactable_tokens", "auto_prune_tool_outputs",
        "prune_protected_tokens", "prune_minimum_tokens",
    ):
        value = getattr(request, key)
        if value is not None:
            settings_to_update[key] = (
                normalize_reasoning_effort(value)
                if key.endswith("_reasoning_effort")
                else value if isinstance(value, str) else json.dumps(value)
            )
    if request.editor_auto_pair_symbols is not None:
        settings_to_update[SETTING_KEY_EDITOR_AUTO_PAIR_SYMBOLS] = json.dumps(
            request.editor_auto_pair_symbols,
            ensure_ascii=False,
        )
    if request.editor_show_line_numbers is not None:
        settings_to_update[SETTING_KEY_EDITOR_SHOW_LINE_NUMBERS] = json.dumps(
            request.editor_show_line_numbers,
            ensure_ascii=False,
        )
    if request.editor_show_markdown_line_numbers is not None:
        settings_to_update[SETTING_KEY_EDITOR_SHOW_MARKDOWN_LINE_NUMBERS] = json.dumps(
            request.editor_show_markdown_line_numbers,
            ensure_ascii=False,
        )

    # 分块参数或嵌入模型变更会使现有索引失效，需要标记重建。
    if index_contract_changed:
        await retrieval_chapter_index_state_repo.mark_all_needs_rebuild(session)
        await retrieval_index_repo.mark_all_needs_rebuild(session)

    if summary_range_changed:
        await invalidate_all_long_term_summaries(session)

    was_collaboration_paused: bool | None = None
    if request.human_ai_collaboration is True:
        from app.collaboration.service import hub

        was_collaboration_paused = hub.paused
        await hub.resume()

    # 批量更新
    try:
        if settings_to_update:
            await setting_repo.bulk_upsert(session, settings_to_update)
        if next_audit_details_persistence is not None:
            set_audit_details_persistence(next_audit_details_persistence)
        if request.telemetry_enabled is not None:
            set_telemetry_enabled(request.telemetry_enabled)

        # 索引配置变更后通知前端刷新索引状态。
        if index_config_changed:
            schedule_emit_index_config(session)

        if request.human_ai_collaboration is not None:
            await session.commit()
    except BaseException:
        if was_collaboration_paused:
            from app.collaboration.service import hub

            await hub.pause()
        raise

    if request.human_ai_collaboration is False:
        from app.collaboration.service import hub

        await hub.pause()

    if request.human_ai_collaboration is not None:
        from app.socket import emit

        await emit(
            "collaboration:settings_changed",
            {"enabled": request.human_ai_collaboration},
        )

    # 返回更新后的完整设置
    return await get_settings(session)


@router.get(
    "/web-search/providers",
    response_model=list[WebSearchProviderInfo],
    summary="获取联网搜索 provider 列表",
)
async def get_web_search_providers() -> list[WebSearchProviderInfo]:
    """返回后端支持的全部联网搜索 provider（按名称字母序）。"""
    return [
        WebSearchProviderInfo.model_validate(provider)
        for provider in list_provider_metadata()
    ]


@router.get(
    "/web-search",
    response_model=WebSearchSettingsResponse,
    summary="获取联网搜索设置",
)
async def get_web_search_settings(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> WebSearchSettingsResponse:
    config = await load_web_search_config(session)
    return _build_web_search_settings_response(config)


def _build_web_search_settings_response(
    config: WebSearchSettings,
) -> WebSearchSettingsResponse:
    return WebSearchSettingsResponse(
        enabled=config.enabled,
        provider=config.provider,
        has_api_keys={
            provider: bool(config.api_keys.get(provider)) for provider in list_provider_names()
        },
        max_results=config.max_results,
        domain_filters=config.domain_filters,
        extras=config.extras,
        trust_proxy_environment=config.trust_proxy_environment,
        bypass_ssrf_protection=config.bypass_ssrf_protection,
    )


@router.put(
    "/web-search",
    response_model=WebSearchSettingsResponse,
    status_code=status.HTTP_200_OK,
    summary="更新联网搜索设置",
)
async def update_web_search_settings(
    request: WebSearchSettingsUpdateRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> WebSearchSettingsResponse:
    config = await load_web_search_config(session)

    previous_provider = config.provider
    if request.enabled is not None:
        config.enabled = request.enabled
    if request.provider is not None:
        provider = request.provider.strip()
        if provider and provider not in list_provider_names():
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"不支持的搜索 provider: {provider}",
            )
        config.provider = provider
    if request.api_key is not None:
        if not config.provider:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="设置 API Key 前必须选择搜索 provider",
            )
        api_key = request.api_key.strip()
        if api_key:
            config.api_keys[config.provider] = api_key
        else:
            config.api_keys.pop(config.provider, None)
    if request.max_results is not None:
        config.max_results = request.max_results
    if request.domain_filters is not None:
        config.domain_filters = normalize_domain_filters(request.domain_filters)
    if request.trust_proxy_environment is not None:
        config.trust_proxy_environment = request.trust_proxy_environment
    if request.bypass_ssrf_protection is not None:
        config.bypass_ssrf_protection = request.bypass_ssrf_protection
    if request.extras is not None:
        valid_keys = {
            field["key"]
            for item in list_provider_metadata()
            if item["name"] == config.provider
            for field in item["fields"]
        }
        config.extras = {
            key: value.strip()
            for key, value in request.extras.items()
            if key in valid_keys and isinstance(value, str) and value.strip()
        }
    elif config.provider != previous_provider:
        config.extras = {}

    await save_web_search_config(session, config)
    return _build_web_search_settings_response(config)


@router.get(
    "/audit-details/storage",
    response_model=AuditDetailsStorageResponse,
    summary="获取 LLM 调用详情存储概览",
)
async def get_audit_details_storage(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuditDetailsStorageResponse:
    storage = await LLMAuditLogRepo(session).get_details_storage()
    return AuditDetailsStorageResponse(
        detail_records_count=storage.detail_records_count,
        detail_bytes=storage.detail_bytes,
    )


@router.delete(
    "/audit-details",
    response_model=ClearAuditDetailsResponse,
    summary="清空 LLM 调用详情",
)
async def clear_audit_details(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClearAuditDetailsResponse:
    cleared = await LLMAuditLogRepo(session).clear_details()
    return ClearAuditDetailsResponse(
        cleared_records_count=cleared.cleared_records_count,
        cleared_detail_bytes=cleared.cleared_detail_bytes,
    )
