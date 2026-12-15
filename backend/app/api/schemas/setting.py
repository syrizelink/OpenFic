# -*- coding: utf-8 -*-
"""
Setting API Schemas - 设置请求/响应模型。
"""

from typing import Literal

from pydantic import BaseModel, Field

from app.agent_runtime.context.settings import ContextSettings
from app.memory.summary_config import DEFAULT_SUMMARY_MODEL
from app.models.clients.model_params import (
    DEFAULT_REASONING_EFFORT,
    ReasoningEffort,
    ReasoningEffortInput,
)

_context_defaults = ContextSettings()


class AgentToolPermissionItem(BaseModel):
    """Agent 工具权限设置项。"""

    tool_name: str = Field(..., description="工具名称")
    mode: str = Field(..., description="权限模式：allow / ask / deny")


class AgentSettingsLockResponse(BaseModel):
    """Agent 会话是否正在锁定相关设置。"""

    is_locked: bool = Field(..., description="是否存在未结束的 Agent 或子智能体会话")


class AuditDetailsStorageResponse(BaseModel):
    """LLM 调用详情的存储概览。"""

    detail_records_count: int = Field(description="包含详情的调用记录数")
    detail_bytes: int = Field(description="详情字段 UTF-8 字节数估算")


class ClearAuditDetailsResponse(BaseModel):
    """清空 LLM 调用详情的结果。"""

    cleared_records_count: int = Field(description="已清空详情的调用记录数")
    cleared_detail_bytes: int = Field(description="已清空详情字段的 UTF-8 字节数估算")


THEME_COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"


class ThemePalette(BaseModel):
    """Radix Custom palette 的基础色和可选完整变量。"""

    accent: str = Field(default="#000000", pattern=THEME_COLOR_PATTERN)
    gray: str = Field(default="#646464", pattern=THEME_COLOR_PATTERN)
    background: str = Field(default="#ffffff", pattern=THEME_COLOR_PATTERN)
    variables: dict[str, str] | None = Field(default=None, description="完整主题 CSS 变量")


def _default_dark_theme_palette() -> ThemePalette:
    return ThemePalette(
        accent="#ffffff",
        gray="#b4b4b4",
        background="#111111",
    )


class ThemeConfig(BaseModel):
    """Radix Themes 可使用的双模式完整色板。"""

    light: ThemePalette = Field(default_factory=ThemePalette)
    dark: ThemePalette = Field(default_factory=_default_dark_theme_palette)


class SettingsResponse(BaseModel):
    """设置响应。"""

    language: str = Field(default="zh-CN", description="语言")
    theme: str = Field(default="light", description="主题")
    theme_preset: str = Field(default="classic", description="主题预设 ID")
    light_theme_preset: str = Field(default="classic", description="浅色主题预设 ID")
    dark_theme_preset: str = Field(default="classic", description="深色主题预设 ID")
    theme_config: ThemeConfig = Field(default_factory=ThemeConfig, description="主题外观配置")
    font_family: str = Field(default="system-ui", description="字体")
    code_font_family: str = Field(default="ui-monospace", description="代码字体")
    base_font_size: int = Field(default=14, description="基础字号（px）")
    editor_font_size: int = Field(default=16, description="编辑器字号（px）")
    default_model: str = Field(default="", description="默认模型 ID")
    light_model: str = Field(default="", description="轻量模型 ID")
    default_model_reasoning_effort: ReasoningEffort = Field(
        default=DEFAULT_REASONING_EFFORT,
        description="默认模型推理强度",
    )
    light_model_reasoning_effort: ReasoningEffort = Field(
        default=DEFAULT_REASONING_EFFORT,
        description="轻量模型推理强度",
    )
    summary_model: str = Field(default=DEFAULT_SUMMARY_MODEL, description="摘要模型引用")
    summary_model_reasoning_effort: ReasoningEffort = Field(
        default=DEFAULT_REASONING_EFFORT,
        description="指定摘要模型时的推理强度",
    )
    summary_auto_generate_chapter: bool = Field(
        default=True,
        description="是否自动生成章节摘要",
    )
    summary_auto_generate_long_term: bool = Field(
        default=True,
        description="是否自动生成区间摘要",
    )
    summary_min_chapter_word_count: int = Field(
        default=500,
        ge=0,
        description="参与摘要的章节最小字数",
    )
    summary_batch_size: int = Field(default=10, ge=1, description="自动摘要批次大小")
    summary_long_term_interval: int = Field(
        default=10,
        ge=1,
        description="区间摘要包含的章节数",
    )
    summary_chapter_target_length: int = Field(
        default=200,
        ge=1,
        description="章节摘要目标字数",
    )
    summary_long_term_target_length: int = Field(
        default=500,
        ge=1,
        description="区间摘要目标字数",
    )
    default_embedding_model: str = Field(default="", description="默认 Embedding 模型 ID")
    index_mode: str = Field(default="off", description="索引启用模式：off/all/selected")
    index_enabled_projects: list[str] = Field(
        default_factory=list, description="启用索引的项目 ID 列表（mode=selected 时生效）"
    )
    index_chunk_size: int = Field(default=800, description="索引分块大小")
    index_chunk_overlap: int = Field(default=100, description="索引分块重叠")
    index_auto_strategy: str = Field(
        default="off", description="自动索引策略：immediate/agent_decided/off"
    )
    index_rerank_enabled: bool = Field(
        default=False,
        description="是否启用检索 rerank 二次排序",
    )
    default_rerank_model: str = Field(default="", description="默认 Rerank 模型 ID")
    agent_bypass_tool_approval: bool = Field(
        default=False,
        description="是否全局放行 Agent 工具审批",
    )
    notifications_enabled: bool = Field(default=False, description="是否启用会话系统通知")
    notify_on_completion: bool = Field(default=True, description="会话完成时通知")
    notify_on_approval: bool = Field(default=True, description="待审批时通知")
    notify_on_question: bool = Field(default=True, description="待回答问题时通知")
    notify_on_error: bool = Field(default=True, description="Agent 运行出错时通知")
    notify_only_when_unfocused: bool = Field(default=True, description="仅在窗口未聚焦时通知")
    agent_tool_permissions: list[AgentToolPermissionItem] = Field(
        default_factory=list, description="Agent 工具权限设置"
    )
    human_ai_collaboration: bool = Field(default=True, description="是否开启人机协同编辑")
    audit_persist_details: bool = Field(default=False, description="是否持久化 LLM 调用详情")
    compress_system_prompts: bool = Field(
        default=False,
        description="是否将连续的 system 消息合并为一条",
    )
    telemetry_enabled: bool = Field(
        default=True,
        description="是否启用 PostHog 错误遥测",
    )
    editor_auto_indent: bool = Field(
        default=True,
        description="换行时若当前段落以两个全角空格开头，是否为下一段自动添加相同前缀",
    )
    editor_auto_convert_punctuation: bool = Field(
        default=False,
        description="输入半角标点符号时是否自动转换为全角",
    )
    llm_connect_timeout: float = 10
    agent_process_display_mode: Literal["standard", "detailed"] = "standard"
    llm_chunk_timeout: float = 120
    llm_request_timeout: float = 600
    auto_compact_context: bool = _context_defaults.auto_compact_context
    compaction_model: str = "__session_model__"
    compaction_model_reasoning_effort: ReasoningEffort = Field(
        default=DEFAULT_REASONING_EFFORT,
        description="指定上下文压缩模型时的推理强度",
    )
    compaction_trigger_ratio: float = Field(default=_context_defaults.compaction_trigger_ratio, gt=0, le=1)
    compaction_tail_token_budget: int = Field(default=_context_defaults.compaction_tail_token_budget, gt=0)
    compaction_tail_window_ratio: float = Field(default=_context_defaults.compaction_tail_window_ratio, gt=0, le=1)
    compaction_min_compactable_tokens: int = Field(default=_context_defaults.compaction_min_compactable_tokens, gt=0)
    auto_prune_tool_outputs: bool = _context_defaults.auto_prune_tool_outputs
    prune_protected_tokens: int = Field(default=_context_defaults.prune_protected_tokens, gt=0)
    prune_minimum_tokens: int = Field(default=_context_defaults.prune_minimum_tokens, gt=0)
    editor_auto_pair_symbols: bool = Field(
        default=False,
        description="输入成对符号的左符号时是否自动补齐右符号",
    )
    editor_show_line_numbers: bool = Field(
        default=False,
        description="是否在章节编辑器中显示行号",
    )
    editor_show_markdown_line_numbers: bool = Field(
        default=False,
        description="是否在 Markdown 编辑器中显示行号",
    )


class SettingsUpdateRequest(BaseModel):
    """设置更新请求。"""

    language: str | None = Field(default=None, description="语言")
    theme: str | None = Field(default=None, description="主题")
    theme_preset: str | None = Field(default=None, description="主题预设 ID")
    light_theme_preset: str | None = Field(default=None, description="浅色主题预设 ID")
    dark_theme_preset: str | None = Field(default=None, description="深色主题预设 ID")
    theme_config: ThemeConfig | None = Field(default=None, description="主题外观配置")
    font_family: str | None = Field(default=None, description="字体")
    code_font_family: str | None = Field(default=None, description="代码字体")
    base_font_size: int | None = Field(default=None, description="基础字号（px）")
    editor_font_size: int | None = Field(default=None, description="编辑器字号（px）")
    default_model: str | None = Field(default=None, description="默认模型 ID")
    light_model: str | None = Field(default=None, description="轻量模型 ID")
    default_model_reasoning_effort: ReasoningEffortInput | None = Field(
        default=None,
        description="默认模型推理强度",
    )
    light_model_reasoning_effort: ReasoningEffortInput | None = Field(
        default=None,
        description="轻量模型推理强度",
    )
    summary_model: str | None = Field(
        default=None,
        description="摘要模型 ID，空值时跟随轻量模型",
    )
    summary_model_reasoning_effort: ReasoningEffortInput | None = Field(
        default=None,
        description="指定摘要模型时的推理强度",
    )
    llm_connect_timeout: float | None = Field(default=None, ge=1, le=86400, allow_inf_nan=False)
    agent_process_display_mode: Literal["standard", "detailed"] | None = None
    llm_chunk_timeout: float | None = Field(default=None, ge=1, le=86400, allow_inf_nan=False)
    llm_request_timeout: float | None = Field(default=None, ge=1, le=86400, allow_inf_nan=False)
    auto_compact_context: bool | None = None
    compaction_model: str | None = Field(default=None, min_length=1)
    compaction_model_reasoning_effort: ReasoningEffortInput | None = Field(
        default=None,
        description="指定上下文压缩模型时的推理强度",
    )
    compaction_trigger_ratio: float | None = Field(default=None, gt=0, le=1)
    compaction_tail_token_budget: int | None = Field(default=None, gt=0)
    compaction_tail_window_ratio: float | None = Field(default=None, gt=0, le=1)
    compaction_min_compactable_tokens: int | None = Field(default=None, gt=0)
    auto_prune_tool_outputs: bool | None = None
    prune_protected_tokens: int | None = Field(default=None, gt=0)
    prune_minimum_tokens: int | None = Field(default=None, gt=0)
    summary_auto_generate_chapter: bool | None = Field(
        default=None,
        description="是否自动生成章节摘要",
    )
    summary_auto_generate_long_term: bool | None = Field(
        default=None,
        description="是否自动生成区间摘要",
    )
    summary_min_chapter_word_count: int | None = Field(
        default=None,
        ge=0,
        description="参与摘要的章节最小字数",
    )
    summary_batch_size: int | None = Field(default=None, ge=1, description="自动摘要批次大小")
    summary_long_term_interval: int | None = Field(
        default=None,
        ge=1,
        description="区间摘要包含的章节数",
    )
    summary_chapter_target_length: int | None = Field(
        default=None,
        ge=1,
        description="章节摘要目标字数",
    )
    summary_long_term_target_length: int | None = Field(
        default=None,
        ge=1,
        description="区间摘要目标字数",
    )
    confirm_summary_range_invalidation: bool = Field(
        default=False,
        description="确认清理所有区间摘要",
    )
    default_embedding_model: str | None = Field(
        default=None,
        description="默认 Embedding 模型 ID",
    )
    index_mode: str | None = Field(default=None, description="索引启用模式")
    index_enabled_projects: list[str] | None = Field(
        default=None, description="启用索引的项目 ID 列表"
    )
    index_chunk_size: int | None = Field(default=None, description="索引分块大小")
    index_chunk_overlap: int | None = Field(default=None, description="索引分块重叠")
    index_auto_strategy: str | None = Field(default=None, description="自动索引策略")
    index_rerank_enabled: bool | None = Field(
        default=None,
        description="是否启用检索 rerank 二次排序",
    )
    default_rerank_model: str | None = Field(
        default=None,
        description="默认 Rerank 模型 ID",
    )
    agent_bypass_tool_approval: bool | None = Field(
        default=None,
        description="是否全局放行 Agent 工具审批",
    )
    notifications_enabled: bool | None = Field(default=None, description="是否启用会话系统通知")
    notify_on_completion: bool | None = None
    notify_on_approval: bool | None = None
    notify_on_question: bool | None = None
    notify_on_error: bool | None = None
    notify_only_when_unfocused: bool | None = None
    agent_tool_permissions: list[AgentToolPermissionItem] | None = Field(
        default=None, description="Agent 工具权限设置"
    )
    human_ai_collaboration: bool | None = Field(default=None, description="是否开启人机协同编辑")
    audit_persist_details: bool | None = Field(
        default=None, description="是否持久化 LLM 调用详情"
    )
    compress_system_prompts: bool | None = Field(
        default=None,
        description="是否将连续的 system 消息合并为一条",
    )
    telemetry_enabled: bool | None = Field(
        default=None,
        description="是否启用 PostHog 错误遥测",
    )
    editor_auto_indent: bool | None = Field(
        default=None,
        description="换行时若当前段落以两个全角空格开头，是否为下一段自动添加相同前缀",
    )
    editor_auto_convert_punctuation: bool | None = Field(
        default=None,
        description="输入半角标点符号时是否自动转换为全角",
    )
    editor_auto_pair_symbols: bool | None = Field(
        default=None,
        description="输入成对符号的左符号时是否自动补齐右符号",
    )
    editor_show_line_numbers: bool | None = Field(
        default=None,
        description="是否在章节编辑器中显示行号",
    )
    editor_show_markdown_line_numbers: bool | None = Field(
        default=None,
        description="是否在 Markdown 编辑器中显示行号",
    )


class WebSearchProviderField(BaseModel):
    """联网搜索 provider 的扩展字段定义。"""

    key: str = Field(..., description="扩展参数键（存入 extras）")
    field_type: str = Field(..., description="字段类型：text / select")
    required: bool = Field(default=False, description="是否必填")
    options: list[str] = Field(default_factory=list, description="select 类型的可选值")


class WebSearchProviderInfo(BaseModel):
    """联网搜索 provider 元数据。"""

    name: str = Field(..., description="provider 名称")
    requires_api_key: bool = Field(..., description="是否需要 API Key")
    fields: list[WebSearchProviderField] = Field(
        default_factory=list, description="扩展字段定义"
    )


class WebSearchSettingsResponse(BaseModel):
    """联网搜索设置响应（不含明文 API Key）。"""

    enabled: bool = Field(..., description="是否启用联网搜索")
    provider: str = Field(..., description="当前 provider 名称")
    has_api_keys: dict[str, bool] = Field(
        default_factory=dict, description="各 provider 是否已配置 API Key"
    )
    max_results: int = Field(..., description="搜索结果数量限制")
    domain_filters: list[str] = Field(default_factory=list, description="域名过滤列表")
    extras: dict[str, str] = Field(default_factory=dict, description="扩展参数")
    trust_proxy_environment: bool = Field(
        default=True,
        description="是否信任代理环境变量",
    )
    bypass_ssrf_protection: bool = Field(
        default=False,
        description="是否绕过网页读取的 SSRF 防护",
    )


class WebSearchSettingsUpdateRequest(BaseModel):
    """联网搜索设置更新请求。"""

    enabled: bool | None = Field(default=None, description="是否启用联网搜索")
    provider: str | None = Field(default=None, description="provider 名称")
    api_key: str | None = Field(
        default=None,
        description="当前 provider 的 API Key：不传保持不变；传空字符串清除；传非空更新",
    )
    extras: dict[str, str] | None = Field(
        default=None, description="扩展参数（整体替换，不传保持不变）"
    )
    max_results: int | None = Field(
        default=None, ge=1, le=20, description="搜索结果数量限制（1-20）"
    )
    domain_filters: list[str] | None = Field(
        default=None, description="需要从搜索结果中排除的域名列表"
    )
    trust_proxy_environment: bool | None = Field(
        default=None,
        description="是否信任代理环境变量",
    )
    bypass_ssrf_protection: bool | None = Field(
        default=None,
        description="是否绕过网页读取的 SSRF 防护",
    )
