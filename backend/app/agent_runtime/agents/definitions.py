"""Default primary and subagent definitions."""

from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal, cast

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from app.agent_runtime.persistence.model import AgentDefinitionRecord
from app.models.clients.model_params import normalize_reasoning_effort


@dataclass(frozen=True)
class AgentDefinition:
    key: str
    display_name: str
    description: str
    kind: Literal["primary", "subagent"]
    prompt_agent_name: str
    model_id: str | None
    enabled_tool_categories: tuple[str, ...]
    enabled_skills: tuple[str, ...]
    metadata: Mapping[str, Any]
    reasoning_effort: str | None = None
    enabled: bool = True
    source: Literal["builtin", "custom"] = "builtin"
    color: str | None = None
    icon: str | None = None
    delegatable_agents: tuple[str, ...] = ()


DEFAULT_AGENT_KEYS: tuple[str, ...] = (
    "build",
    "plan",
    "explore",
    "composer",
    "auditor",
    "writer",
    "reviewer",
    "actor",
)


DEFAULT_AGENT_DEFINITIONS: Mapping[str, AgentDefinition] = MappingProxyType(
    {
        "build": AgentDefinition(
            key="build",
            display_name="Build",
            description="默认的 Agent，执行通用的写作任务，并在需要时调度子 Agent 完成工作",
            kind="primary",
            prompt_agent_name="build",
            model_id=None,
            enabled_tool_categories=(
                "orchestration",
                "interaction",
                "web_search",
                "web_fetch",
                "docs",
                "plan",
                "skill_management",
                "file_read",
                "chapter_read",
                "chapter_write",
                "summary_read",
                "world_read",
                "world_write",
                "note_read",
                "note_write",
                "character_read",
                "character_write",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
            color="blue",
            icon="pen-tool",
            delegatable_agents=(
                "explore",
                "composer",
                "auditor",
                "writer",
                "actor",
                "reviewer",
            ),
        ),
        "plan": AgentDefinition(
            key="plan",
            display_name="Plan",
            description="专注于规划和协调，组织子 Agent 工作、审查与交付，负责执行系统写作的任务",
            kind="primary",
            prompt_agent_name="plan",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "orchestration",
                "interaction",
                "docs",
                "plan",
                "chapter_read",
                "summary_read",
                "world_read",
                "note_read",
                "character_read",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
            color="green",
            icon="list-checks",
            delegatable_agents=(
                "explore",
                "composer",
                "auditor",
                "writer",
                "actor",
                "reviewer",
            ),
        ),
        "explore": AgentDefinition(
            key="explore",
            display_name="Explore",
            description="负责信息搜集、上下文梳理与证据查找",
            kind="subagent",
            prompt_agent_name="explore",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "chapter_read",
                "summary_read",
                "world_read",
                "web_search",
                "web_fetch",
                "docs",
                "note_read",
                "character_read",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
        "composer": AgentDefinition(
            key="composer",
            display_name="Composer",
            description="负责剧情设计、结构规划与写作方案的组织",
            kind="subagent",
            prompt_agent_name="composer",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "chapter_read",
                "summary_read",
                "world_read",
                "world_write",
                "plan",
                "note_read",
                "note_write",
                "character_read",
                "character_write",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
        "auditor": AgentDefinition(
            key="auditor",
            display_name="Auditor",
            description="负责审查计划，产出评审意见、指出问题并提出修正建议。",
            kind="subagent",
            prompt_agent_name="auditor",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "chapter_read",
                "summary_read",
                "world_read",
                "plan",
                "note_read",
                "character_read",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
        "writer": AgentDefinition(
            key="writer",
            display_name="Writer",
            description="负责章节内容撰写、补写与正文修改。",
            kind="subagent",
            prompt_agent_name="writer",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "chapter_read",
                "summary_read",
                "world_read",
                "plan",
                "chapter_write",
                "note_read",
                "note_write",
                "character_read",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
        "actor": AgentDefinition(
            key="actor",
            display_name="Actor",
            description="负责按既定目标执行修改并推进具体动作。",
            kind="subagent",
            prompt_agent_name="actor",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "plan",
                "chapter_read",
                "chapter_write",
                "summary_read",
                "world_read",
                "world_write",
                "note_read",
                "note_write",
                "character_read",
                "character_write",
                "character_relationship",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
        "reviewer": AgentDefinition(
            key="reviewer",
            display_name="Reviewer",
            description="负责审查写作内容，产出评审意见、指出问题并提出修正建议。",
            kind="subagent",
            prompt_agent_name="reviewer",
            model_id=None,
            enabled_tool_categories=(
                "file_read",
                "chapter_read",
                "summary_read",
                "world_read",
                "plan",
                "character_read",
                "character_relationship",
                "note_read",
            ),
            enabled_skills=(),
            metadata=MappingProxyType({}),
        ),
    }
)


def get_default_agent_definition(key: str) -> AgentDefinition:
    return DEFAULT_AGENT_DEFINITIONS[key]


def agent_definition_from_record(record: AgentDefinitionRecord) -> AgentDefinition:
    return AgentDefinition(
        key=record.key,
        display_name=record.display_name,
        description=record.description,
        kind=cast(Literal["primary", "subagent"], record.kind),
        prompt_agent_name=record.prompt_agent_name,
        model_id=record.model_id,
        reasoning_effort=(
            normalize_reasoning_effort(record.reasoning_effort)
            if record.reasoning_effort is not None
            else None
        ),
        enabled_tool_categories=tuple(record.enabled_tool_categories or ()),
        enabled_skills=tuple(record.enabled_skills or ()),
        metadata=MappingProxyType(dict(record.metadata_json or {})),
        enabled=record.enabled,
        source=cast(Literal["builtin", "custom"], record.source),
        color=record.color,
        icon=record.icon,
        delegatable_agents=tuple(record.delegatable_agents or ()),
    )


async def load_agent_definition(
    session: AsyncSession,
    key: str,
) -> AgentDefinition:
    result = await session.execute(
        select(AgentDefinitionRecord).where(col(AgentDefinitionRecord.key) == key)
    )
    record = result.scalar_one_or_none()
    if record is not None:
        return agent_definition_from_record(record)
    return get_default_agent_definition(key)


async def load_all_agent_definitions(
    session: AsyncSession,
) -> dict[str, AgentDefinition]:
    definitions = {key: DEFAULT_AGENT_DEFINITIONS[key] for key in DEFAULT_AGENT_KEYS}
    result = await session.execute(
        select(AgentDefinitionRecord).order_by(
            col(AgentDefinitionRecord.order_index),
            col(AgentDefinitionRecord.key),
        )
    )
    for record in result.scalars():
        definitions[record.key] = agent_definition_from_record(record)
    return definitions
