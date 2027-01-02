"""Tests for OpenFic official documentation tools."""

import json
from unittest.mock import AsyncMock, patch

import pytest
import respx
from httpx import Response

from app.agent_runtime.agents.definitions import DEFAULT_AGENT_DEFINITIONS
from app.agent_runtime.agents.tool_categories import TOOL_CATEGORIES
from app.agent_runtime.tools import ToolRegistry
from app.agent_runtime.tools.errors import ToolExecutionError
from app.agent_runtime.tools.impls.docs.read_openfic_doc import ReadOpenFicDocTool
from app.agent_runtime.tools.impls.docs.search_openfic_docs import SearchOpenFicDocsTool
from app.agent_runtime.tools.impls.docs.service import (
    OPENFIC_DOCS_BASE_URL,
    OPENFIC_DOCS_SEARCH_URL,
    normalize_doc_path,
    parse_search_results,
    strip_mintlify_frontmatter,
)


def _make_state() -> dict:
    return {
        "session_id": "sess-1",
        "task_id": "task-1",
        "project_id": "proj-1",
        "model_config": {},
        "active_agent": None,
        "is_completed": False,
        "error": None,
        "retry_count": 0,
        "message_checkpoints": [],
        "user_request": "",
        "current_revision_id": "rev-1",
    }


def test_docs_tools_registered_and_assigned() -> None:
    names = set(ToolRegistry.list_names())
    assert "search_openfic_docs" in names
    assert "read_openfic_doc" in names
    assert TOOL_CATEGORIES["docs"] == ("search_openfic_docs", "read_openfic_doc")
    assert "docs" in DEFAULT_AGENT_DEFINITIONS["build"].enabled_tool_categories
    assert "docs" in DEFAULT_AGENT_DEFINITIONS["plan"].enabled_tool_categories
    assert "docs" in DEFAULT_AGENT_DEFINITIONS["explore"].enabled_tool_categories


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("feature/skill", "feature/skill"),
        ("/feature/skill", "feature/skill"),
        ("/feature/skill.md", "feature/skill"),
        ("/feature/skill.mdx", "feature/skill"),
        ("feature/skill#usage", "feature/skill"),
        ("docs/feature/skill", "feature/skill"),
        (f"{OPENFIC_DOCS_BASE_URL}/feature/skill", "feature/skill"),
        (f"{OPENFIC_DOCS_BASE_URL}/feature/skill.md#section", "feature/skill"),
        ("/", "index"),
        (f"{OPENFIC_DOCS_BASE_URL}/", "index"),
    ],
)
def test_normalize_doc_path_valid(raw: str, expected: str) -> None:
    assert normalize_doc_path(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "../secret",
        "feature/../other",
        "feature\\skill",
        "feature/skill?raw=1",
        "https://example.com/docs/feature/skill",
        "http://openfic.syrizelink.top/docs/feature/skill",
        "https://openfic.syrizelink.top/other/page",
    ],
)
def test_normalize_doc_path_rejects_invalid(raw: str) -> None:
    with pytest.raises(ToolExecutionError):
        normalize_doc_path(raw)


def test_strip_mintlify_frontmatter_removes_agent_header_and_index_note() -> None:
    raw = (
        "---\n"
        "agent:\n"
        "  instructions: Use search API\n"
        "---\n\n"
        "> ## Documentation Index\n"
        "> Fetch the complete documentation index at: https://openfic.syrizelink.top/docs/llms.txt\n\n"
        "# 技能\n\n"
        "正文内容。\n"
    )
    assert strip_mintlify_frontmatter(raw) == "# 技能\n\n正文内容。"


def test_parse_search_results_sorts_by_score_and_preserves_inner_headings() -> None:
    raw = (
        '# Search results for "test"\n\n'
        "## 第二条\n\n"
        f"Source: {OPENFIC_DOCS_BASE_URL}/second\n"
        "Path: /second\n"
        "Score: 0.70\n\n"
        "## 正文里的子标题\n\n"
        "第二条内容。\n\n"
        "## 第一条\n\n"
        f"Source: {OPENFIC_DOCS_BASE_URL}/first#intro\n"
        "Path: /first\n"
        "Score: 0.95\n\n"
        "第一条内容。\n"
    )
    results = parse_search_results(raw, max_results=5)
    assert [item.path for item in results] == ["first", "second"]
    assert results[0].score == 0.95
    assert "## 正文里的子标题" in results[1].content
    assert len(parse_search_results(raw, max_results=1)) == 1


@pytest.mark.asyncio
@respx.mock
async def test_search_openfic_docs_tool_returns_structured_results() -> None:
    markdown = (
        '# Search results for "技能"\n\n'
        "## 技能\n\n"
        f"Source: {OPENFIC_DOCS_BASE_URL}/feature/skill\n"
        "Path: /feature/skill\n"
        "Score: 0.99\n\n"
        "技能使用说明。\n"
    )
    route = respx.get(OPENFIC_DOCS_SEARCH_URL).mock(
        return_value=Response(
            200,
            text=markdown,
            headers={"content-type": "text/markdown; charset=utf-8"},
        )
    )
    tool = SearchOpenFicDocsTool(_state=_make_state())
    with patch(
        "app.agent_runtime.tools.impls.docs.search_openfic_docs.load_docs_trust_env",
        new=AsyncMock(return_value=False),
    ):
        output = await tool._execute(query="技能", max_results=3)

    assert route.called
    assert route.calls.last.request.url.params["q"] == "技能"
    data = json.loads(output)
    assert data["query"] == "技能"
    assert len(data["results"]) == 1
    assert data["results"][0]["path"] == "feature/skill"
    assert data["results"][0]["score"] == 0.99


@pytest.mark.asyncio
@respx.mock
async def test_read_doc_tool_paginates_and_strips_frontmatter() -> None:
    raw_doc = (
        "---\n"
        "agent:\n"
        "  instructions: search\n"
        "---\n\n"
        "# 技能\n\n"
        "ABCDEFGHIJ"
    )
    route = respx.get(f"{OPENFIC_DOCS_BASE_URL}/feature/skill.md").mock(
        return_value=Response(
            200,
            text=raw_doc,
            headers={"content-type": "text/markdown; charset=utf-8"},
        )
    )
    tool = ReadOpenFicDocTool(_state=_make_state())
    with patch(
        "app.agent_runtime.tools.impls.docs.read_openfic_doc.load_docs_trust_env",
        new=AsyncMock(return_value=False),
    ):
        first = json.loads(await tool._execute(path="/feature/skill", start_index=0, max_chars=8))
        second = json.loads(
            await tool._execute(
                path="/feature/skill",
                start_index=first["next_start_index"],
                max_chars=100,
            )
        )

    assert route.call_count == 2
    assert first["title"] == "技能"
    assert first["path"] == "feature/skill"
    assert first["truncated"] is True
    assert first["next_start_index"] == 8
    assert first["content"] == "# 技能\n\nAB"
    assert second["content"] == "CDEFGHIJ"
    assert second["truncated"] is False
    assert second["next_start_index"] is None


@pytest.mark.asyncio
@respx.mock
async def test_read_doc_rejects_off_domain_redirect() -> None:
    respx.get(f"{OPENFIC_DOCS_BASE_URL}/feature/skill.md").mock(
        return_value=Response(
            302,
            headers={"location": "https://evil.example.com/phishing"},
        )
    )
    tool = ReadOpenFicDocTool(_state=_make_state())
    with (
        patch(
            "app.agent_runtime.tools.impls.docs.read_openfic_doc.load_docs_trust_env",
            new=AsyncMock(return_value=False),
        ),
        pytest.raises(ToolExecutionError, match="重定向超出允许范围"),
    ):
        await tool._execute(path="feature/skill")


@pytest.mark.asyncio
@respx.mock
async def test_read_doc_handles_404() -> None:
    respx.get(f"{OPENFIC_DOCS_BASE_URL}/missing/page.md").mock(
        return_value=Response(404, text="Not found")
    )
    tool = ReadOpenFicDocTool(_state=_make_state())
    with (
        patch(
            "app.agent_runtime.tools.impls.docs.read_openfic_doc.load_docs_trust_env",
            new=AsyncMock(return_value=False),
        ),
        pytest.raises(ToolExecutionError, match="文档页面不存在"),
    ):
        await tool._execute(path="missing/page")
