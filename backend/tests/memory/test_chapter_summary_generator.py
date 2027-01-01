# -*- coding: utf-8 -*-

from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from langchain_core.messages import SystemMessage
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import AuditContext
from app.memory.chapter.summary_generator import (
    ChapterSummaryPrompt,
    LongTermSummaryPrompt,
    build_chapter_summary_prompt,
    build_long_term_summary_prompt,
    generate_chapter_summary_from_prompt,
    generate_long_term_summary_from_prompt,
)
from app.models.clients.llm_client import LLMResponse
from app.storage.models.chapter import Chapter
from app.storage.models.chapter_summary import ChapterSummary
from app.storage.models.project import Project
from app.storage.models.volume import Volume


@pytest.mark.asyncio
async def test_build_chapter_summary_prompt_includes_previous_chapter_and_target(
    session: AsyncSession,
) -> None:
    project = Project(title="项目", description="")
    session.add(project)
    await session.flush()
    volume = Volume(project_id=project.id, title="第一卷", order=1, chapter_count=2)
    session.add(volume)
    await session.flush()
    previous_chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第一章",
        content="上一章原文",
        order=1,
    )
    target_chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第二章",
        content="本章原文",
        order=2,
    )
    session.add_all([previous_chapter, target_chapter])
    await session.flush()
    session.add(
        ChapterSummary(
            project_id=project.id,
            summary_type="chapter",
            status="ready",
            chapter_id=previous_chapter.id,
            volume_id=volume.id,
            chapter_order=1,
            start_time="地球历 2026-01-01 00:00",
            characters_json='["张三"]',
            locations_json='["京城"]',
        )
    )
    await session.flush()

    prompt = await build_chapter_summary_prompt(session, target_chapter.id)

    assert len(prompt.messages) >= 3
    assert any("emit_chapter_summary" in message.content for message in prompt.messages)
    assert prompt.messages[-2].content == (
        "以下部分是上一个章节的有关内容，用以帮助你连贯的理解剧情信息，该部分与你要总结的内容**无关**。\n"
        "<previous_chapter>\n"
        "  <title>第一章</title>\n"
        "  <start_time>地球历 2026-01-01 00:00</start_time>\n"
        "  <characters>[\"张三\"]</characters>\n"
        "  <locations>[\"京城\"]</locations>\n"
        "  <content>上一章原文</content>\n"
        "</previous_chapter>"
    )
    assert prompt.messages[-1].content == (
        "以下部分是你需要总结的章节内容。\n"
        "<target_chapter>\n"
        "  <title>第二章</title>\n"
        "  <content>本章原文</content>\n"
        "</target_chapter>"
    )
    assert all("{{getmem" not in message.content for message in prompt.messages)
    assert all("{{getworld}}" not in message.content for message in prompt.messages)


@pytest.mark.asyncio
async def test_build_chapter_summary_prompt_omits_previous_chapter_part_for_first_volume_chapter(
    session: AsyncSession,
) -> None:
    project = Project(title="项目", description="")
    session.add(project)
    await session.flush()
    previous_volume = Volume(project_id=project.id, title="第一卷", order=1, chapter_count=1)
    target_volume = Volume(project_id=project.id, title="第二卷", order=2, chapter_count=1)
    session.add_all([previous_volume, target_volume])
    await session.flush()
    session.add(
        Chapter(
            project_id=project.id,
            volume_id=previous_volume.id,
            title="上一卷第一章",
            content="不应注入的原文",
            order=1,
        )
    )
    chapter = Chapter(
        project_id=project.id,
        volume_id=target_volume.id,
        title="第一章",
        content="本章原文",
        order=1,
    )
    session.add(chapter)
    await session.flush()

    prompt = await build_chapter_summary_prompt(session, chapter.id)

    assert all("<previous_chapter>" not in message.content for message in prompt.messages)
    assert prompt.messages[-1].content == (
        "以下部分是你需要总结的章节内容。\n"
        "<target_chapter>\n"
        "  <title>第一章</title>\n"
        "  <content>本章原文</content>\n"
        "</target_chapter>"
    )


@pytest.mark.asyncio
async def test_build_long_term_summary_prompt_omits_default_context(session: AsyncSession) -> None:
    project = Project(title="项目", description="")
    session.add(project)
    await session.flush()
    volume = Volume(project_id=project.id, title="第一卷", order=1, chapter_count=1)
    session.add(volume)
    await session.flush()
    chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第一章",
        content="章节原文",
        order=1,
    )
    session.add(chapter)
    await session.flush()
    summary = ChapterSummary(
        project_id=project.id,
        summary_type="chapter",
        status="ready",
        chapter_id=chapter.id,
        volume_id=volume.id,
        chapter_order=1,
        summary="章节摘要",
    )

    prompt = await build_long_term_summary_prompt(session, [summary], [chapter])

    assert any("emit_long_term_summary" in message.content for message in prompt.messages)
    assert prompt.messages[-1].content == (
        "以下部分是你需要总结的摘要内容\n"
        "<target_summaries>\n"
        "  <sum1>\n"
        "    <title>第一章</title>\n"
        "    <content>章节摘要</content>\n"
        "  </sum1>\n"
        "</target_summaries>"
    )
    assert all("{{getmem" not in message.content for message in prompt.messages)
    assert all("{{getworld}}" not in message.content for message in prompt.messages)


@pytest.mark.asyncio
async def test_build_chapter_summary_prompt_merges_system_messages_when_enabled(
    session: AsyncSession,
) -> None:
    project = Project(title="项目", description="")
    session.add(project)
    await session.flush()
    volume = Volume(project_id=project.id, title="第一卷", order=1, chapter_count=2)
    session.add(volume)
    await session.flush()
    previous_chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第一章",
        content="上一章原文",
        order=1,
    )
    target_chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第二章",
        content="本章原文",
        order=2,
    )
    session.add_all([previous_chapter, target_chapter])
    await session.flush()

    with patch(
        "app.agent_runtime.context.processors.compress.setting_repo.get_by_key",
        new=AsyncMock(
            return_value=SimpleNamespace(key="compress_system_prompts", value="true")
        ),
    ):
        prompt = await build_chapter_summary_prompt(session, target_chapter.id)

    assert len(prompt.messages) == 1
    assert "<previous_chapter>" in prompt.messages[0].content
    assert "<target_chapter>" in prompt.messages[0].content


@pytest.mark.asyncio
async def test_build_long_term_summary_prompt_merges_system_messages_when_enabled(
    session: AsyncSession,
) -> None:
    project = Project(title="项目", description="")
    session.add(project)
    await session.flush()
    volume = Volume(project_id=project.id, title="第一卷", order=1, chapter_count=1)
    session.add(volume)
    await session.flush()
    chapter = Chapter(
        project_id=project.id,
        volume_id=volume.id,
        title="第一章",
        content="章节原文",
        order=1,
    )
    session.add(chapter)
    await session.flush()
    summary = ChapterSummary(
        project_id=project.id,
        summary_type="chapter",
        status="ready",
        chapter_id=chapter.id,
        volume_id=volume.id,
        chapter_order=1,
        summary="章节摘要",
    )

    with patch(
        "app.agent_runtime.context.processors.compress.setting_repo.get_by_key",
        new=AsyncMock(
            return_value=SimpleNamespace(key="compress_system_prompts", value="true")
        ),
    ):
        prompt = await build_long_term_summary_prompt(session, [summary], [chapter])

    assert len(prompt.messages) == 1
    assert "<target_summaries>" in prompt.messages[0].content


class _StubAuditContext:
    @asynccontextmanager
    async def llm_call(self, **_kwargs):
        yield SimpleNamespace(record_response=MagicMock())


def _make_audit_context() -> AuditContext:
    return cast(AuditContext, _StubAuditContext())


def _make_llm_client(response: LLMResponse) -> MagicMock:
    client = MagicMock()
    client.bind_tools = MagicMock()
    client.generate_with_tools = AsyncMock(return_value=response)
    return client


@pytest.mark.asyncio
async def test_generate_chapter_summary_falls_back_to_plain_text_json() -> None:
    response = LLMResponse(
        content=(
            '{"start_time": "2026-01-01 08:00", "end_time": "2026-01-01 10:00", '
            '"characters": ["张三", "李四"], "locations": ["京城"], '
            '"summary": "张三与李四在京城会面并商议后续行动。"}'
        ),
        tool_calls=[],
        finish_reason="stop",
        usage={"total_tokens": 120},
    )
    client = _make_llm_client(response)
    prompt = ChapterSummaryPrompt(messages=[SystemMessage(content="sys")])

    with patch("app.memory.chapter.summary_generator.logger.warning") as mock_warn:
        result = await generate_chapter_summary_from_prompt(
            client,
            prompt,
            audit_context=_make_audit_context(),
            model_id="m1",
            model_provider="kimi-code-plan-cn",
            model_name="k3.2-flash",
        )

    assert result.start_time == "2026-01-01 08:00"
    assert result.end_time == "2026-01-01 10:00"
    assert result.characters == ["张三", "李四"]
    assert result.locations == ["京城"]
    assert result.summary == "张三与李四在京城会面并商议后续行动。"
    assert result.token_count == 120
    mock_warn.assert_called_once()


@pytest.mark.asyncio
async def test_generate_chapter_summary_falls_back_to_fenced_json() -> None:
    response = LLMResponse(
        content=(
            "```json\n"
            '{"start_time": "第一日", "end_time": "第一日晚", '
            '"characters": ["王五"], "locations": ["客栈"], '
            '"summary": "王五夜宿客栈，听闻城中异动。"}\n'
            "```"
        ),
        tool_calls=None,
        finish_reason="stop",
    )
    client = _make_llm_client(response)
    prompt = ChapterSummaryPrompt(messages=[SystemMessage(content="sys")])

    result = await generate_chapter_summary_from_prompt(
        client,
        prompt,
        audit_context=_make_audit_context(),
        model_id="m1",
        model_provider="kimi-code-plan-cn",
        model_name="k3.2-flash",
    )

    assert result.characters == ["王五"]
    assert result.locations == ["客栈"]
    assert result.summary == "王五夜宿客栈，听闻城中异动。"


@pytest.mark.asyncio
async def test_generate_long_term_summary_falls_back_to_plain_text_json() -> None:
    response = LLMResponse(
        content=(
            "```json\n"
            '{"start_time": "第一章", "end_time": "第五章", '
            '"summary": "主角初入京城并卷入暗流。"}\n'
            "```"
        ),
        tool_calls=[],
        finish_reason="stop",
        usage={"total_tokens": 200},
    )
    client = _make_llm_client(response)
    prompt = LongTermSummaryPrompt(
        messages=[SystemMessage(content="sys")],
        summaries_text="<target_summaries/>",
    )

    with patch("app.memory.chapter.summary_generator.logger.warning") as mock_warn:
        result = await generate_long_term_summary_from_prompt(
            client,
            prompt,
            audit_context=_make_audit_context(),
            model_id="m1",
            model_provider="kimi-code-plan-cn",
            model_name="k3.2-flash",
        )

    assert result.start_time == "第一章"
    assert result.end_time == "第五章"
    assert result.summary == "主角初入京城并卷入暗流。"
    assert result.token_count == 200
    mock_warn.assert_called_once()


@pytest.mark.asyncio
async def test_generate_chapter_summary_prefers_tool_call_over_content() -> None:
    response = LLMResponse(
        content='{"summary": "不应被使用"}',
        tool_calls=[
            {
                "name": "emit_chapter_summary",
                "args": {
                    "start_time": "Day 1",
                    "end_time": "Day 2",
                    "characters": ["甲"],
                    "locations": ["乙"],
                    "summary": "来自工具调用的摘要。",
                },
            }
        ],
        finish_reason="tool_calls",
    )
    client = _make_llm_client(response)
    prompt = ChapterSummaryPrompt(messages=[SystemMessage(content="sys")])

    with patch("app.memory.chapter.summary_generator.logger.warning") as mock_warn:
        result = await generate_chapter_summary_from_prompt(
            client,
            prompt,
            audit_context=_make_audit_context(),
            model_id="m1",
            model_provider="kimi-code-plan-cn",
            model_name="k3.2-flash",
        )

    assert result.summary == "来自工具调用的摘要。"
    mock_warn.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        "",
        "这不是 JSON 文本",
        '["not", "a", "dict"]',
        '{"error": "rate limit"}',
        '{"summary": "主角抵达京城"}',
        '{"summary": ""}',
        '{"summary": "   "}',
        '{"summary": {"error": "invalid"}}',
        '{"summary": 123}',
    ],
)
async def test_generate_chapter_summary_raises_when_neither_tool_call_nor_valid_json(
    content: str,
) -> None:
    response = LLMResponse(content=content, tool_calls=[], finish_reason="stop")
    client = _make_llm_client(response)
    prompt = ChapterSummaryPrompt(messages=[SystemMessage(content="sys")])

    with pytest.raises(ValueError, match="模型未调用必需工具: emit_chapter_summary"):
        await generate_chapter_summary_from_prompt(
            client,
            prompt,
            audit_context=_make_audit_context(),
            model_id="m1",
            model_provider="kimi-code-plan-cn",
            model_name="k3.2-flash",
        )

    lt_prompt = LongTermSummaryPrompt(
        messages=[SystemMessage(content="sys")],
        summaries_text="<target_summaries/>",
    )
    with pytest.raises(ValueError, match="模型未调用必需工具: emit_long_term_summary"):
        await generate_long_term_summary_from_prompt(
            client,
            lt_prompt,
            audit_context=_make_audit_context(),
            model_id="m1",
            model_provider="kimi-code-plan-cn",
            model_name="k3.2-flash",
        )
