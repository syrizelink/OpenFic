# -*- coding: utf-8 -*-
"""
Settings API 测试。
"""

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.encryption import EncryptionService
from app.models.repos import model_provider_repo, model_repo
from app.audit.queue import audit_queue
from app.storage.models.llm_audit_log import LLMAuditLog
from app.storage.models.retrieval_index import RetrievalIndex
from app.storage.models.retrieval_chapter_index_state import RetrievalChapterIndexState
from app.storage.repos import setting_repo


EXPECTED_AGENT_TOOL_PERMISSIONS = [
    {"tool_name": "activate_skill", "mode": "allow"},
    {"tool_name": "ask_user", "mode": "allow"},
    {"tool_name": "create_character", "mode": "ask"},
    {"tool_name": "create_character_relationship", "mode": "ask"},
    {"tool_name": "create_note_category", "mode": "ask"},
    {"tool_name": "create_skill", "mode": "ask"},
    {"tool_name": "create_skill_reference_doc", "mode": "ask"},
    {"tool_name": "create_volume", "mode": "ask"},
    {"tool_name": "create_world_entry", "mode": "ask"},
    {"tool_name": "delete_chapter", "mode": "ask"},
    {"tool_name": "delete_character", "mode": "ask"},
    {"tool_name": "delete_character_relationship", "mode": "ask"},
    {"tool_name": "delete_note", "mode": "ask"},
    {"tool_name": "delete_note_category", "mode": "ask"},
    {"tool_name": "delete_skill", "mode": "ask"},
    {"tool_name": "delete_skill_reference_doc", "mode": "ask"},
    {"tool_name": "delete_volume", "mode": "ask"},
    {"tool_name": "delete_world_entry", "mode": "ask"},
    {"tool_name": "dispatch_subagent", "mode": "allow"},
    {"tool_name": "edit_chapter", "mode": "ask"},
    {"tool_name": "edit_character", "mode": "ask"},
    {"tool_name": "edit_character_relationship", "mode": "ask"},
    {"tool_name": "edit_note", "mode": "ask"},
    {"tool_name": "edit_note_category", "mode": "ask"},
    {"tool_name": "edit_skill", "mode": "ask"},
    {"tool_name": "edit_skill_reference_doc", "mode": "ask"},
    {"tool_name": "edit_volume", "mode": "ask"},
    {"tool_name": "edit_world_entry", "mode": "ask"},
    {"tool_name": "get_skill", "mode": "allow"},
    {"tool_name": "get_skill_reference_doc", "mode": "allow"},
    {"tool_name": "list_chapters", "mode": "allow"},
    {"tool_name": "list_characters", "mode": "allow"},
    {"tool_name": "list_file", "mode": "allow"},
    {"tool_name": "list_notes", "mode": "allow"},
    {"tool_name": "list_skills", "mode": "allow"},
    {"tool_name": "list_subagents", "mode": "allow"},
    {"tool_name": "list_volumes", "mode": "allow"},
    {"tool_name": "list_world_entries", "mode": "allow"},
    {"tool_name": "move_chapter_to_volume", "mode": "ask"},
    {"tool_name": "move_note", "mode": "ask"},
    {"tool_name": "notify_subagent", "mode": "allow"},
    {"tool_name": "query_character_relationships", "mode": "allow"},
    {"tool_name": "read_chapter", "mode": "allow"},
    {"tool_name": "read_chapter_summaries", "mode": "allow"},
    {"tool_name": "read_character", "mode": "allow"},
    {"tool_name": "read_file", "mode": "allow"},
    {"tool_name": "read_note", "mode": "allow"},
    {"tool_name": "read_openfic_doc", "mode": "allow"},
    {"tool_name": "read_range_summaries", "mode": "allow"},
    {"tool_name": "read_world_entry", "mode": "allow"},
    {"tool_name": "recycle_subagent", "mode": "allow"},
    {"tool_name": "reference_skill", "mode": "allow"},
    {"tool_name": "search_chapters", "mode": "allow"},
    {"tool_name": "search_openfic_docs", "mode": "allow"},
    {"tool_name": "update_index", "mode": "allow"},
    {"tool_name": "web_fetch", "mode": "allow"},
    {"tool_name": "web_search", "mode": "allow"},
    {"tool_name": "write_chapter", "mode": "ask"},
    {"tool_name": "write_note", "mode": "ask"},
    {"tool_name": "write_plan", "mode": "ask"},
]


def _expected_agent_tool_permissions(**mode_overrides: str) -> list[dict[str, str]]:
    return [
        {
            "tool_name": item["tool_name"],
            "mode": mode_overrides.get(item["tool_name"], item["mode"]),
        }
        for item in EXPECTED_AGENT_TOOL_PERMISSIONS
    ]


@pytest.mark.asyncio
async def test_get_settings_default(client: AsyncClient) -> None:
    """测试获取默认设置。"""
    response = await client.get("/api/v1/settings")
    assert response.status_code == 200
    data = response.json()
    # 验证默认值
    assert data["language"] == "zh-CN"
    assert data["theme"] == "light"
    assert data["theme_preset"] == "classic"
    assert data["light_theme_preset"] == "classic"
    assert data["dark_theme_preset"] == "classic"
    assert data["theme_config"] == {
        "light": {
            "accent": "#000000",
            "gray": "#646464",
            "background": "#ffffff",
        },
        "dark": {
            "accent": "#ffffff",
            "gray": "#b4b4b4",
            "background": "#111111",
        },
    }
    assert data["font_family"] == "system-ui"
    assert data["code_font_family"] == "ui-monospace"
    assert data["base_font_size"] == 14
    assert data["editor_font_size"] == 16
    assert data["default_model"] == ""
    assert data["light_model"] == ""
    assert data["default_model_reasoning_effort"] == "medium"
    assert data["light_model_reasoning_effort"] == "medium"
    assert data["summary_model_reasoning_effort"] == "medium"
    assert data["compaction_model_reasoning_effort"] == "medium"
    assert data["default_embedding_model"] == ""
    assert data["index_mode"] == "off"
    assert data["index_enabled_projects"] == []
    assert data["index_chunk_size"] == 800
    assert data["index_chunk_overlap"] == 100
    assert data["index_auto_strategy"] == "off"
    assert data["index_rerank_enabled"] is False
    assert data["default_rerank_model"] == ""
    assert data["agent_bypass_tool_approval"] is False
    assert data["notifications_enabled"] is False
    assert data["notify_on_completion"] is True
    assert data["notify_on_approval"] is True
    assert data["notify_on_question"] is True
    assert data["notify_on_error"] is True
    assert data["notify_only_when_unfocused"] is True
    assert data["agent_tool_permissions"] == EXPECTED_AGENT_TOOL_PERMISSIONS
    assert data["audit_persist_details"] is False
    assert data["compress_system_prompts"] is False
    assert data["agent_process_display_mode"] == "standard"
    assert data["editor_auto_indent"] is True
    assert data["editor_auto_convert_punctuation"] is False
    assert data["editor_auto_pair_symbols"] is False
    assert data["editor_show_line_numbers"] is False
    assert data["editor_show_markdown_line_numbers"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["detailed", "standard"])
async def test_update_agent_process_display_mode(
    client: AsyncClient, session: AsyncSession, mode: str
) -> None:
    response = await client.put(
        "/api/v1/settings", json={"agent_process_display_mode": mode}
    )
    assert response.status_code == 200
    assert response.json()["agent_process_display_mode"] == mode
    stored = await setting_repo.get_by_key(session, "agent_process_display_mode")
    assert stored is not None
    assert stored.value == mode
    response = await client.get("/api/v1/settings")
    assert response.json()["agent_process_display_mode"] == mode
    response = await client.patch("/api/v1/settings", json={"language": "en"})
    assert response.json()["agent_process_display_mode"] == mode


@pytest.mark.asyncio
async def test_reject_invalid_agent_process_display_mode(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings", json={"agent_process_display_mode": "verbose"}
    )
    assert response.status_code == 422


@pytest.mark.asyncio
async def test_update_settings_language(client: AsyncClient) -> None:
    """测试更新语言设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"language": "en"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["language"] == "en"
    # 其他设置保持默认值
    assert data["theme"] == "light"
    assert data["font_family"] == "system-ui"


@pytest.mark.asyncio
async def test_update_settings_theme(client: AsyncClient) -> None:
    """测试更新主题设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"theme": "dark"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["theme"] == "dark"


@pytest.mark.asyncio
async def test_update_settings_theme_configuration(client: AsyncClient) -> None:
    """主题预设和 Radix 外观配置应可保存并返回。"""
    response = await client.put(
        "/api/v1/settings",
        json={
            "theme": "dark",
            "theme_preset": "custom",
            "light_theme_preset": "solarized",
            "dark_theme_preset": "nord",
            "theme_config": {
                "light": {
                    "accent": "#268bd2",
                    "gray": "#839496",
                    "background": "#fdf6e3",
                },
                "dark": {
                    "accent": "#268bd2",
                    "gray": "#839496",
                    "background": "#002b36",
                },
            },
        },
    )

    assert response.status_code == 200
    assert response.json()["theme_preset"] == "custom"
    assert response.json()["light_theme_preset"] == "solarized"
    assert response.json()["dark_theme_preset"] == "nord"
    assert response.json()["theme_config"] == {
        "light": {
            "accent": "#268bd2",
            "gray": "#839496",
            "background": "#fdf6e3",
        },
        "dark": {
            "accent": "#268bd2",
            "gray": "#839496",
            "background": "#002b36",
        },
    }


@pytest.mark.asyncio
async def test_get_settings_invalid_theme_configuration_falls_back(
    client: AsyncClient,
    session: AsyncSession,
) -> None:
    """数据库中的非法主题配置应回退到安全默认值。"""
    await setting_repo.upsert(
        session,
        "theme_config",
        '{"light":{"background":"not-a-hex"}}',
    )
    await session.commit()

    response = await client.get("/api/v1/settings")

    assert response.status_code == 200
    assert response.json()["theme_config"] == {
        "light": {
            "accent": "#000000",
            "gray": "#646464",
            "background": "#ffffff",
        },
        "dark": {
            "accent": "#ffffff",
            "gray": "#b4b4b4",
            "background": "#111111",
        },
    }


@pytest.mark.asyncio
async def test_update_settings_font(client: AsyncClient) -> None:
    """测试更新字体设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"font_family": "Noto Sans SC Variable"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["font_family"] == "Noto Sans SC Variable"


@pytest.mark.asyncio
async def test_update_settings_base_font_size(client: AsyncClient) -> None:
    """测试更新基础字号设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"base_font_size": 16},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["base_font_size"] == 16


@pytest.mark.asyncio
async def test_update_settings_editor_font_size(client: AsyncClient) -> None:
    """测试更新编辑器字号设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_font_size": 18},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["editor_font_size"] == 18


@pytest.mark.asyncio
async def test_update_settings_multiple(client: AsyncClient) -> None:
    """测试同时更新多个设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={
            "language": "en",
            "theme": "dark",
            "font_family": "Noto Sans SC Variable",
        },
    )
    assert response.status_code == 200
    data = response.json()
    assert data["language"] == "en"
    assert data["theme"] == "dark"
    assert data["font_family"] == "Noto Sans SC Variable"


@pytest.mark.asyncio
async def test_update_settings_persistence(client: AsyncClient) -> None:
    """测试设置持久化。"""
    # 更新设置
    await client.put(
        "/api/v1/settings",
        json={"language": "en", "theme": "dark"},
    )

    # 再次获取，验证持久化
    response = await client.get("/api/v1/settings")
    assert response.status_code == 200
    data = response.json()
    assert data["language"] == "en"
    assert data["theme"] == "dark"


@pytest.mark.asyncio
async def test_update_settings_partial(client: AsyncClient) -> None:
    """测试部分更新设置（只更新部分字段）。"""
    # 先设置初始值
    await client.put(
        "/api/v1/settings",
        json={"language": "en", "theme": "dark", "font_family": "Noto Sans SC Variable"},
    )

    # 只更新语言
    response = await client.put(
        "/api/v1/settings",
        json={"language": "zh-CN"},
    )
    assert response.status_code == 200
    data = response.json()
    # 语言被更新
    assert data["language"] == "zh-CN"
    # 其他设置保持不变
    assert data["theme"] == "dark"
    assert data["font_family"] == "Noto Sans SC Variable"


@pytest.mark.asyncio
async def test_update_settings_default_model(client: AsyncClient) -> None:
    """测试更新默认模型设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"default_model": "model-123"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["default_model"] == "model-123"
    assert data["light_model"] == ""


@pytest.mark.asyncio
async def test_update_settings_light_model(client: AsyncClient) -> None:
    """测试更新轻量模型设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"light_model": "model-456"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["light_model"] == "model-456"


@pytest.mark.asyncio
async def test_update_settings_model_persistence(client: AsyncClient) -> None:
    """测试模型设置持久化。"""
    await client.put(
        "/api/v1/settings",
        json={"default_model": "model-123", "light_model": "model-456"},
    )

    response = await client.get("/api/v1/settings")
    assert response.status_code == 200
    data = response.json()
    assert data["default_model"] == "model-123"
    assert data["light_model"] == "model-456"


@pytest.mark.asyncio
async def test_update_settings_reasoning_effort_persistence(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={
            "default_model_reasoning_effort": "high",
            "light_model_reasoning_effort": "low",
            "summary_model_reasoning_effort": "xhigh",
            "compaction_model_reasoning_effort": "auto",
        },
    )

    assert response.status_code == 200
    data = response.json()
    assert data["default_model_reasoning_effort"] == "high"
    assert data["light_model_reasoning_effort"] == "low"
    assert data["summary_model_reasoning_effort"] == "xhigh"
    assert data["compaction_model_reasoning_effort"] == "auto"

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["compaction_model_reasoning_effort"] == "auto"


@pytest.mark.asyncio
async def test_update_settings_normalizes_legacy_off_reasoning_effort(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={"default_model_reasoning_effort": "off"},
    )

    assert response.status_code == 200
    assert response.json()["default_model_reasoning_effort"] == "auto"


@pytest.mark.asyncio
async def test_update_settings_rejects_invalid_reasoning_effort(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={"default_model_reasoning_effort": "extreme"},
    )

    assert response.status_code == 422


@pytest.mark.asyncio
async def test_patch_settings_default_embedding_model(client: AsyncClient) -> None:
    response = await client.patch(
        "/api/v1/settings",
        json={"default_embedding_model": "embedding-model-1"},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["default_embedding_model"] == "embedding-model-1"

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["default_embedding_model"] == "embedding-model-1"


@pytest.mark.asyncio
async def test_update_rerank_settings_persistence(client: AsyncClient) -> None:
    """rerank 开关与模型选择应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"index_rerank_enabled": True, "default_rerank_model": "rerank-1"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["index_rerank_enabled"] is True
    assert data["default_rerank_model"] == "rerank-1"

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.json()["index_rerank_enabled"] is True
    assert follow_up.json()["default_rerank_model"] == "rerank-1"


async def _create_embedding_model(session: AsyncSession, model_id: str):
    from app.settings import settings

    encryption_service = EncryptionService(settings.encryption_key)
    provider = await model_provider_repo.create(
        session=session,
        name=f"Provider {model_id}",
        url="https://api.test.com",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="openai",
    )
    return await model_repo.create(
        session=session,
        name=f"Embedding {model_id}",
        provider_id=provider.id,
        model_id=model_id,
        task_type="embedding",
        dimensions=3,
    )


@pytest.mark.asyncio
async def test_changing_default_embedding_model_marks_retrieval_indexes_for_rebuild(
    client: AsyncClient,
    session: AsyncSession,
) -> None:
    project_response = await client.post("/api/v1/projects", data={"title": "检索项目"})
    project_id = project_response.json()["id"]
    volume_id = (await client.get(f"/api/v1/projects/{project_id}/volumes")).json()[0]["id"]
    chapter_response = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json={"volume_id": volume_id, "title": "第一章", "content": "正文"},
    )
    chapter_id = chapter_response.json()["id"]
    old_model = await _create_embedding_model(session, "embed-old")
    new_model = await _create_embedding_model(session, "embed-new")
    retrieval_index = RetrievalIndex(
        index_key=f"chapters:{project_id}",
        table_name=f"chapters_{project_id}",
        status="ready",
        embedding_model_ref_id=old_model.id,
        embedding_model_id_snapshot=old_model.model_id,
        embedding_dimensions_snapshot=3,
    )
    chapter_state = RetrievalChapterIndexState(
        project_id=project_id,
        chapter_id=chapter_id,
        index_key=f"chapters:{project_id}",
        status="ready",
        source_hash="old-hash",
        embedding_model_ref_id=old_model.id,
        chunk_count=2,
    )
    session.add(retrieval_index)
    session.add(chapter_state)
    await setting_repo.upsert(session, "default_embedding_model", old_model.id)
    await session.commit()

    response = await client.patch(
        "/api/v1/settings",
        json={"default_embedding_model": new_model.id},
    )

    assert response.status_code == 200
    await session.refresh(retrieval_index)
    await session.refresh(chapter_state)
    assert response.json()["default_embedding_model"] == new_model.id
    assert retrieval_index.status == "needs_rebuild"
    assert chapter_state.status == "needs_rebuild"

    rows = (
        await session.execute(select(RetrievalChapterIndexState))
    ).scalars().all()
    assert [row.status for row in rows] == ["needs_rebuild"]


@pytest.mark.asyncio
async def test_update_settings_notifications_enabled(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={"notifications_enabled": True},
    )
    assert response.status_code == 200
    assert response.json()["notifications_enabled"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.json()["notifications_enabled"] is True

    disabled = await client.put(
        "/api/v1/settings",
        json={"notifications_enabled": False},
    )
    assert disabled.json()["notifications_enabled"] is False


@pytest.mark.asyncio
async def test_update_settings_notification_events_independently(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={"notify_on_completion": False, "notify_on_approval": False},
    )
    assert response.status_code == 200
    assert response.json()["notify_on_completion"] is False
    assert response.json()["notify_on_approval"] is False
    assert response.json()["notify_on_question"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.json()["notify_on_completion"] is False
    assert follow_up.json()["notify_on_approval"] is False
    assert follow_up.json()["notify_on_question"] is True

    updated = await client.put("/api/v1/settings", json={"notify_on_question": False})
    assert updated.json()["notify_on_question"] is False
    assert updated.json()["notify_on_completion"] is False

    error_disabled = await client.put("/api/v1/settings", json={"notify_on_error": False})
    assert error_disabled.json()["notify_on_error"] is False
    assert error_disabled.json()["notify_on_question"] is False
    assert (await client.get("/api/v1/settings")).json()["notify_on_error"] is False


@pytest.mark.asyncio
async def test_update_settings_notification_focus_preference(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/settings",
        json={"notify_only_when_unfocused": False},
    )
    assert response.status_code == 200
    assert response.json()["notify_only_when_unfocused"] is False
    assert (await client.get("/api/v1/settings")).json()["notify_only_when_unfocused"] is False


@pytest.mark.asyncio
async def test_update_settings_agent_bypass_tool_approval(client: AsyncClient) -> None:
    """测试更新工具审批放行设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={"agent_bypass_tool_approval": True},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["agent_bypass_tool_approval"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["agent_bypass_tool_approval"] is True


@pytest.mark.asyncio
async def test_update_settings_audit_persist_details(client: AsyncClient) -> None:
    """审计详情记录开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"audit_persist_details": False},
    )

    assert response.status_code == 200
    assert response.json()["audit_persist_details"] is False

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["audit_persist_details"] is False

    await client.put(
        "/api/v1/settings",
        json={"audit_persist_details": True},
    )


@pytest.mark.asyncio
async def test_update_settings_editor_auto_indent(client: AsyncClient) -> None:
    """编辑器段落自动缩进开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_auto_indent": False},
    )

    assert response.status_code == 200
    assert response.json()["editor_auto_indent"] is False

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["editor_auto_indent"] is False


@pytest.mark.asyncio
async def test_update_settings_editor_auto_convert_punctuation(client: AsyncClient) -> None:
    """编辑器自动转换半角符号开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_auto_convert_punctuation": True},
    )

    assert response.status_code == 200
    assert response.json()["editor_auto_convert_punctuation"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["editor_auto_convert_punctuation"] is True


@pytest.mark.asyncio
async def test_update_settings_editor_auto_pair_symbols(client: AsyncClient) -> None:
    """编辑器成对符号自动补齐开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_auto_pair_symbols": True},
    )

    assert response.status_code == 200
    assert response.json()["editor_auto_pair_symbols"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["editor_auto_pair_symbols"] is True


@pytest.mark.asyncio
async def test_update_settings_editor_show_line_numbers(client: AsyncClient) -> None:
    """编辑器行号显示开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_show_line_numbers": True},
    )

    assert response.status_code == 200
    assert response.json()["editor_show_line_numbers"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["editor_show_line_numbers"] is True


@pytest.mark.asyncio
async def test_update_settings_editor_show_markdown_line_numbers(client: AsyncClient) -> None:
    """Markdown 编辑器行号显示开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"editor_show_markdown_line_numbers": True},
    )

    assert response.status_code == 200
    assert response.json()["editor_show_markdown_line_numbers"] is True

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["editor_show_markdown_line_numbers"] is True


@pytest.mark.asyncio
async def test_update_settings_compress_system_prompts(client: AsyncClient) -> None:
    """压缩系统提示词开关应可持久化。"""
    response = await client.put(
        "/api/v1/settings",
        json={"compress_system_prompts": False},
    )

    assert response.status_code == 200
    assert response.json()["compress_system_prompts"] is False

    follow_up = await client.get("/api/v1/settings")
    assert follow_up.status_code == 200
    assert follow_up.json()["compress_system_prompts"] is False

    enabled = await client.put(
        "/api/v1/settings",
        json={"compress_system_prompts": True},
    )
    assert enabled.status_code == 200
    assert enabled.json()["compress_system_prompts"] is True

    enabled_follow_up = await client.get("/api/v1/settings")
    assert enabled_follow_up.status_code == 200
    assert enabled_follow_up.json()["compress_system_prompts"] is True


@pytest.mark.asyncio
async def test_context_settings_defaults_and_persistence(client: AsyncClient) -> None:
    initial = await client.get("/api/v1/settings")
    assert initial.status_code == 200
    assert {key: initial.json()[key] for key in (
        "auto_compact_context", "compaction_model", "compaction_trigger_ratio",
        "compaction_tail_token_budget", "compaction_tail_window_ratio",
        "compaction_min_compactable_tokens", "auto_prune_tool_outputs",
        "prune_protected_tokens", "prune_minimum_tokens",
    )} == {
        "auto_compact_context": True,
        "compaction_model": "__session_model__",
        "compaction_trigger_ratio": 0.8,
        "compaction_tail_token_budget": 20_000,
        "compaction_tail_window_ratio": 0.5,
        "compaction_min_compactable_tokens": 2_000,
        "auto_prune_tool_outputs": False,
        "prune_protected_tokens": 100_000,
        "prune_minimum_tokens": 20_000,
    }
    patch = {
        "auto_compact_context": False,
        "compaction_model": "dedicated-model-record",
        "compaction_trigger_ratio": 0.65,
        "compaction_tail_token_budget": 12_000,
        "compaction_tail_window_ratio": 0.4,
        "compaction_min_compactable_tokens": 1_500,
        "auto_prune_tool_outputs": True,
        "prune_protected_tokens": 50_000,
        "prune_minimum_tokens": 10_000,
    }
    updated = await client.put("/api/v1/settings", json=patch)
    assert updated.status_code == 200
    assert all(updated.json()[key] == value for key, value in patch.items())
    follow_up = await client.get("/api/v1/settings")
    assert all(follow_up.json()[key] == value for key, value in patch.items())


@pytest.mark.asyncio
async def test_context_settings_reject_invalid_values(client: AsyncClient) -> None:
    for patch in (
        {"compaction_model": ""},
        {"compaction_trigger_ratio": 0},
        {"compaction_tail_window_ratio": 1.1},
        {"compaction_tail_token_budget": 0},
        {"prune_minimum_tokens": -1},
    ):
        response = await client.put("/api/v1/settings", json=patch)
        assert response.status_code == 422


@pytest.mark.asyncio
async def test_audit_persistence_memory_state_does_not_change_when_settings_write_fails(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """设置写入失败时，内存中的审计开关必须保持原值。"""
    audit_queue.set_persist_details(True)

    async def fail_bulk_upsert(*_args, **_kwargs):
        raise RuntimeError("settings write failed")

    monkeypatch.setattr("app.api.routers.settings.setting_repo.bulk_upsert", fail_bulk_upsert)

    with pytest.raises(RuntimeError, match="settings write failed"):
        await client.put(
            "/api/v1/settings",
            json={"audit_persist_details": False},
        )

    assert audit_queue._persist_details is True


@pytest.mark.asyncio
async def test_audit_details_storage_and_clear_preserve_metrics(
    client: AsyncClient,
    session: AsyncSession,
) -> None:
    """清空详情不应删除调用统计，并应返回 UTF-8 字节占用。"""
    project_response = await client.post("/api/v1/projects", data={"title": "审计项目"})
    project_id = project_response.json()["id"]
    audit_log = LLMAuditLog(
        id="audit-detail-1",
        project_id=project_id,
        operation="writer",
        model_id="model-1",
        status="success",
        request_messages='[{"content":"输入"}]',
        tool_references='[{"name":"tool"}]',
        response_content="输出",
        response_tool_calls='[{"name":"tool"}]',
        tool_call_results='[{"result":"完成"}]',
        extra_data='{"source":"test"}',
        tokens_total=42,
        latency_ms=120,
        tool_calls_count=1,
    )
    session.add(audit_log)
    await session.flush()

    storage_response = await client.get("/api/v1/settings/audit-details/storage")

    assert storage_response.status_code == 200
    storage = storage_response.json()
    assert storage["detail_records_count"] == 1
    assert storage["detail_bytes"] == sum(
        len(value.encode("utf-8"))
        for value in (
            audit_log.request_messages,
            audit_log.tool_references,
            audit_log.response_content,
            audit_log.response_tool_calls,
            audit_log.tool_call_results,
            audit_log.extra_data,
        )
        if value is not None
    )
    assert audit_log.has_details is True
    assert audit_log.detail_bytes == storage["detail_bytes"]

    clear_response = await client.delete("/api/v1/settings/audit-details")

    assert clear_response.status_code == 200
    assert clear_response.json() == {
        "cleared_records_count": 1,
        "cleared_detail_bytes": storage["detail_bytes"],
    }
    await session.refresh(audit_log)
    assert audit_log.request_messages is None
    assert audit_log.tool_references is None
    assert audit_log.response_content is None
    assert audit_log.response_tool_calls is None
    assert audit_log.tool_call_results is None
    assert audit_log.extra_data is None
    assert audit_log.has_details is False
    assert audit_log.detail_bytes == 0
    assert audit_log.tokens_total == 42
    assert audit_log.latency_ms == 120
    assert audit_log.tool_calls_count == 1


@pytest.mark.asyncio
async def test_update_settings_agent_tool_permissions(client: AsyncClient) -> None:
    """测试更新 Agent 工具权限设置。"""
    response = await client.put(
        "/api/v1/settings",
        json={
            "agent_tool_permissions": [
                {"tool_name": "write_chapter", "mode": "allow"},
                {"tool_name": "edit_chapter", "mode": "deny"},
            ]
        },
    )
    assert response.status_code == 200
    data = response.json()
    assert data["agent_tool_permissions"] == _expected_agent_tool_permissions(
        write_chapter="allow",
        edit_chapter="deny",
    )


@pytest.mark.asyncio
async def test_plugin_tool_permission_survives_settings_roundtrip(client: AsyncClient, session) -> None:
    from app.agent_runtime.tools.base import HookContext
    from app.agent_runtime.tools.hooks.auth import auth_hook

    permission = {"tool_name": "plugin_example_echo", "mode": "deny"}
    response = await client.put("/api/v1/settings", json={"agent_tool_permissions": [permission]})
    assert response.status_code == 200
    assert permission in response.json()["agent_tool_permissions"]
    result = await auth_hook(HookContext(
        tool_name=permission["tool_name"], access_level="readonly", args={},
        state={"session_id": "s", "project_id": "p"},
        config={"configurable": {"db_session": session}},
    ))
    assert result.proceed is False
    assert result.interrupt_payload["denied"] is True
    response = await client.get("/api/v1/settings")
    assert response.status_code == 200
    assert permission in response.json()["agent_tool_permissions"]
    response = await client.put("/api/v1/settings", json={"language": "en"})
    assert response.status_code == 200
    assert permission in response.json()["agent_tool_permissions"]


@pytest.mark.asyncio
async def test_get_settings_does_not_lazy_persist_agent_tool_permissions(
    client: AsyncClient, session
) -> None:
    """首次读取设置只返回默认值，不应懒写入数据库。"""
    response = await client.get("/api/v1/settings")

    assert response.status_code == 200
    setting = await setting_repo.get_by_key(session, "agent_tool_permissions")
    assert setting is None
    bypass_setting = await setting_repo.get_by_key(session, "agent_bypass_tool_approval")
    assert bypass_setting is None
