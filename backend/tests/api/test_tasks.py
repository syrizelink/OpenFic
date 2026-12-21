# -*- coding: utf-8 -*-
"""Task API contract tests for agent-runtime backed tasks."""

import json
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import status
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.modes import AgentMode
from app.agent_runtime.persistence.child_runs import (
    claim_next_child_run_request,
    complete_child_run_request,
    create_child_run,
    enqueue_child_run_request,
    rollback_child_runs_for_parent_revisions,
    update_child_run_status,
)
from app.agent_runtime.persistence import repo as agent_run_repo
from app.agent_runtime.persistence.model import (
    AgentChildRun,
    AgentChildRunRequest,
    AgentContextCompaction,
    AgentRunMessage,
    PlanRecord,
    PlanTodoRecord,
)
from app.agent_runtime.persistence.task_projection import (
    load_task_message_page_for_agent_session,
    load_task_messages_for_agent_session,
)
from app.storage.models.llm_audit_log import LLMAuditLog
from app.storage.models.revision import Revision
from app.storage.services import task_service


@pytest.mark.asyncio
class TestTaskAPI:
    async def seed_messages(self, session, task, total, user_seqs, *, session_id=None):
        rows = [
            AgentRunMessage(
                id=f"{session_id or task.agent_session_id}-{seq}",
                session_id=session_id or task.agent_session_id,
                task_id=task.id,
                project_id=task.project_id,
                seq=seq,
                role="user" if seq in user_seqs else "assistant",
                content=str(seq),
                status="complete",
            )
            for seq in range(total)
        ]
        session.add_all(rows)
        await session.commit()
        return rows

    @pytest.mark.parametrize(
        ("total", "user_seqs", "oldest"),
        [
            (350, {0, 250}, 250),
            (350, {0, 230, 240}, 240),
            (450, {0, 160}, 160),
            (450, {0, 150}, 150),
            (450, {0, 149}, 150),
            (450, set(), 150),
            (300, set(), 0),
            (350, {0, 251}, 50),
            (280, {0}, 0),
            (20, set(), 0),
            (0, set(), None),
        ],
    )
    async def test_message_page_turn_boundaries(self, client, session, total, user_seqs, oldest):
        task, _, _ = await self.create_agent_task(client, session)
        await self.seed_messages(session, task, total, user_seqs)
        with (
            patch.object(agent_run_repo, "list_by_session", side_effect=AssertionError("full scan")),
            patch.object(agent_run_repo, "list_session_page", wraps=agent_run_repo.list_session_page) as pages,
        ):
            response = await client.get(f"/api/v1/tasks/{task.id}")
        assert response.status_code == 200
        data = response.json()
        assert data["messages_cursor"] == oldest
        assert data["messages_has_more"] is (oldest is not None and oldest > 0)
        assert [int(message["content"]) for message in data["messages"]] == list(
            range(oldest or 0, total)
        )
        assert pages.call_count <= 3
        assert all(call.kwargs["limit"] == 100 for call in pages.call_args_list)
        if oldest == 250:
            assert pages.call_count == 1

    async def test_cursor_pages_are_exclusive_stable_with_gaps_and_new_messages(self, client, session):
        task, _, _ = await self.create_agent_task(client, session)
        rows = await self.seed_messages(session, task, 12, {0, 4, 8})
        for row in rows:
            row.seq *= 2
        await session.commit()
        first = (await client.get(f"/api/v1/tasks/{task.id}?page_size=4")).json()
        assert first["messages_cursor"] == 16
        await agent_run_repo.insert_message(
            session, session_id=task.agent_session_id, task_id=task.id,
            project_id=task.project_id, role="assistant", status="complete", content="new",
        )
        second = (await client.get(f"/api/v1/tasks/{task.id}?page_size=4&cursor=16")).json()
        assert [m["content"] for m in second["messages"]] == ["4", "5", "6", "7"]
        assert second["messages_cursor"] == 8
        third = (await client.get(f"/api/v1/tasks/{task.id}?page_size=4&cursor=8")).json()
        assert [m["content"] for m in third["messages"]] == ["0", "1", "2", "3"]
        assert third["messages_cursor"] == 0
        assert third["messages_has_more"] is False
        empty = (await client.get(f"/api/v1/tasks/{task.id}?cursor=0")).json()
        assert empty["messages"] == []
        assert empty["messages_cursor"] is None
        assert empty["messages_has_more"] is False

    @pytest.mark.parametrize("query", ["cursor=-1", "cursor=no", "page_size=0", "page_size=101"])
    async def test_message_page_rejects_invalid_parameters(self, client, session, query):
        task, _, _ = await self.create_agent_task(client, session)
        assert (await client.get(f"/api/v1/tasks/{task.id}?{query}")).status_code == 422

    async def test_patch_task_returns_default_message_page(self, client, session):
        task, _, _ = await self.create_agent_task(client, session)
        await self.seed_messages(session, task, 350, {0, 250})
        response = await client.patch(f"/api/v1/tasks/{task.id}", json={"title": "renamed"})
        assert response.status_code == 200
        data = response.json()
        assert data["title"] == "renamed"
        assert len(data["messages"]) == 100
        assert data["messages_cursor"] == 250
        assert data["messages_has_more"] is True

    @pytest.mark.parametrize(
        ("reply", "expected"),
        [("revised", {"assistant_content": "revised"}), (None, None)],
    )
    async def test_subagent_session_tracks_first_start_and_latest_completion(
        self, client, session, reply, expected,
    ):
        task, _, _ = await self.create_agent_task(client, session)
        child = await create_child_run(
            session, parent_session_id=task.agent_session_id, parent_task_id=task.id,
            parent_thread_id=task.agent_session_id, child_thread_id="child-turns",
            agent_key="writer", dispatch_id="dispatch-turns", tool_call_id="call-turns", request={},
        )
        url = f"/api/v1/agent/subagents/{child.id}"
        with patch("app.agent_runtime.persistence.child_runs.datetime") as clock:
            clock.now.return_value = datetime(2025, 1, 1)
            first = await claim_next_child_run_request(session, child.id)
        await complete_child_run_request(
            session, first.id, assistant_content="draft", completed_at=datetime(2025, 1, 2),
        )
        initial = (await client.get(url)).json()

        await enqueue_child_run_request(
            session, child_run_id=child.id, request_kind="notify", content="revise",
            parent_revision_id="revision-notify",
        )
        second = await claim_next_child_run_request(session, child.id)
        running = (await client.get(url)).json()
        await complete_child_run_request(session, second.id, assistant_content=reply)
        await session.refresh(child)
        completed = (await client.get(url)).json()

        assert initial["started_at"] == first.started_at.isoformat()
        assert initial["completed_at"] == first.completed_at.isoformat()
        assert initial["result"] == {"assistant_content": "draft"}
        assert running["started_at"] == initial["started_at"]
        assert running["completed_at"] is None
        assert running["result"] is None
        assert completed["started_at"] == initial["started_at"]
        assert completed["completed_at"] == second.completed_at.isoformat()
        assert completed["result"] == expected

        await rollback_child_runs_for_parent_revisions(session, parent_revision_ids=["revision-notify"])
        restored = (await client.get(url)).json()
        assert restored["completed_at"] == initial["completed_at"]
        assert restored["result"] == initial["result"]

        await update_child_run_status(session, child.id, "completed", result={})
        assert (await client.get(url)).json()["result"] == {}

    @pytest.mark.parametrize("assistant_content", ["draft", None])
    async def test_subagent_session_omits_reply_rolled_back_during_read(
        self, client, session, assistant_content,
    ):
        task, _, _ = await self.create_agent_task(client, session)
        child = await create_child_run(
            session, parent_session_id=task.agent_session_id, parent_task_id=task.id,
            parent_thread_id=task.agent_session_id, child_thread_id="child-rollback",
            agent_key="writer", dispatch_id="dispatch-rollback", tool_call_id="call-rollback",
            request={}, parent_revision_id="revision-rollback",
        )
        first = await claim_next_child_run_request(session, child.id)
        completed_at = datetime(2025, 1, 2)
        await complete_child_run_request(
            session, first.id, assistant_content=assistant_content, completed_at=completed_at,
        )
        before = (await client.get(f"/api/v1/agent/subagents/{child.id}")).json()
        assert before["completed_at"] == completed_at.isoformat()

        async def rollback_during_read(reader, *args, **kwargs):
            async with AsyncSession(bind=await reader.connection(), expire_on_commit=False) as writer:
                await rollback_child_runs_for_parent_revisions(
                    writer, parent_revision_ids=["revision-rollback"],
                )
                assert (await writer.get(AgentChildRunRequest, first.id)).status == "cancelled"
            return await load_task_message_page_for_agent_session(reader, *args, **kwargs)

        with patch(
            "app.api.routers.agent_runtime.load_task_message_page_for_agent_session",
            side_effect=rollback_during_read,
        ):
            data = (await client.get(f"/api/v1/agent/subagents/{child.id}")).json()
        assert data["result"] is None
        assert data["completed_at"] is None

    async def test_subagent_session_pairs_reply_with_completion_during_read(self, client, session):
        task, _, _ = await self.create_agent_task(client, session)
        child = await create_child_run(
            session, parent_session_id=task.agent_session_id, parent_task_id=task.id,
            parent_thread_id=task.agent_session_id, child_thread_id="child-race",
            agent_key="writer", dispatch_id="dispatch-race", tool_call_id="call-race", request={},
        )
        first = await claim_next_child_run_request(session, child.id)
        await complete_child_run_request(
            session, first.id, assistant_content="draft", completed_at=datetime(2025, 1, 2),
        )
        revised_at = datetime(2025, 1, 3)

        async def finish_during_read(reader, *args, **kwargs):
            # Keep the run already loaded by the GET in the reader's identity map.
            async with AsyncSession(bind=await reader.connection(), expire_on_commit=False) as writer:
                await enqueue_child_run_request(
                    writer, child_run_id=child.id, request_kind="notify", content="revise",
                )
                second = await claim_next_child_run_request(writer, child.id)
                await complete_child_run_request(
                    writer, second.id, assistant_content="revised", completed_at=revised_at,
                )
            return await load_task_message_page_for_agent_session(reader, *args, **kwargs)

        with patch(
            "app.api.routers.agent_runtime.load_task_message_page_for_agent_session",
            side_effect=finish_during_read,
        ):
            data = (await client.get(f"/api/v1/agent/subagents/{child.id}")).json()
        assert data["result"] == {"assistant_content": "revised"}
        assert data["completed_at"] == revised_at.isoformat()

    async def test_subagent_uses_same_message_pagination(self, client, session):
        task, _, _ = await self.create_agent_task(client, session)
        child = await create_child_run(
            session, parent_session_id=task.agent_session_id, parent_task_id=task.id,
            parent_thread_id=task.agent_session_id, child_thread_id="child-pagination",
            agent_key="writer", dispatch_id="dispatch-page", tool_call_id="call-page", request={},
        )
        await self.seed_messages(session, task, 350, {0, 240}, session_id=child.child_thread_id)
        data = (await client.get(f"/api/v1/agent/subagents/{child.id}")).json()
        assert len(data["messages"]) == 110
        assert data["messages_cursor"] == 240
        assert data["messages_has_more"] is True
        data = (await client.get(f"/api/v1/agent/subagents/{child.id}?cursor=240&page_size=10")).json()
        assert data["messages_cursor"] == 210
        assert len(data["messages"]) == 30

    async def test_tool_projection_across_capped_pages_keeps_args_identity_and_latest_result(
        self, client, session,
    ):
        task, _, _ = await self.create_agent_task(client, session)
        rows = await self.seed_messages(session, task, 306, set())
        rows[0].content = ""
        rows[0].tool_calls = json.dumps([
            {"id": "cross-page", "name": "write_chapter", "args": {"title": "chapter"}}
        ])
        for seq in (1, 305):
            rows[seq].role = "tool"
            rows[seq].tool_call_id = "cross-page"
            rows[seq].tool_name = "write_chapter"
            rows[seq].content = json.dumps({"success": seq == 305})
        await session.commit()
        data = (await client.get(f"/api/v1/tasks/{task.id}")).json()
        assert data["messages_cursor"] == 6
        tool = next(m for m in data["messages"] if m["role"] == "tool")
        assert tool["id"] == rows[1].id
        assert tool["payload"]["tool_args"] == {"title": "chapter"}
        assert tool["payload"]["tool_result"]["success"] is True
        older = (await client.get(f"/api/v1/tasks/{task.id}?cursor=6")).json()
        assert all(m["role"] != "tool" for m in older["messages"])
        full = await load_task_messages_for_agent_session(session, task.agent_session_id)
        assert next(m.id for m in full if m.role == "tool") == tool["id"]

    @pytest.mark.parametrize("caller_seq", [1, 6])
    async def test_tool_page_uses_latest_call_arguments(self, client, session, caller_seq):
        task, _, _ = await self.create_agent_task(client, session)
        rows = await self.seed_messages(session, task, 306, set())
        for seq, title in ((0, "old"), (caller_seq, "latest")):
            rows[seq].tool_calls = json.dumps([
                {"id": "repeated-call", "name": "write_chapter", "args": {"title": title}}
            ])
        rows[305].role = "tool"
        rows[305].tool_call_id = "repeated-call"
        rows[305].tool_name = "write_chapter"
        await session.commit()
        full = await load_task_messages_for_agent_session(session, task.agent_session_id)
        expected = next(m for m in full if m.role == "tool").payload["tool_args"]
        data = (await client.get(f"/api/v1/tasks/{task.id}")).json()
        tool = next(m for m in data["messages"] if m["role"] == "tool")
        assert tool["payload"]["tool_args"] == expected == {"title": "latest"}

    @pytest.mark.parametrize("query", ["cursor=-1", "cursor=no", "page_size=0", "page_size=101"])
    async def test_subagent_message_page_rejects_invalid_parameters(self, client, session, query):
        task, _, _ = await self.create_agent_task(client, session)
        child = await create_child_run(
            session, parent_session_id=task.agent_session_id, parent_task_id=task.id,
            parent_thread_id=task.agent_session_id, child_thread_id="child-invalid-pagination",
            agent_key="writer", dispatch_id="dispatch-invalid", tool_call_id="call-invalid", request={},
        )
        response = await client.get(f"/api/v1/agent/subagents/{child.id}?{query}")
        assert response.status_code == 422

    async def test_parent_filters_cross_page_subagent_tools_and_advances_empty_projection(
        self, client, session,
    ):
        task, _, _ = await self.create_agent_task(client, session)
        rows = await self.seed_messages(session, task, 306, set())
        rows[0].tool_calls = json.dumps([{"id": "dispatch", "name": "dispatch_subagent", "args": {}}])
        rows[1].agent_id = "writer"
        rows[1].tool_calls = json.dumps([{"id": "internal", "name": "write_chapter", "args": {}}])
        for row in rows[6:]:
            row.agent_id = "writer"
        rows[305].agent_id = None
        rows[305].role = "tool"
        rows[305].tool_call_id = "internal"
        rows[305].tool_name = "write_chapter"
        await session.commit()
        data = (await client.get(f"/api/v1/tasks/{task.id}")).json()
        assert data["messages"] == []
        assert data["messages_cursor"] == 6
        assert data["messages_has_more"] is True

    async def test_pagination_counts_raw_rows_and_preserves_seq_order(self, client, session):
        task, _, _ = await self.create_agent_task(client, session)
        rows = await self.seed_messages(session, task, 4, {0})
        rows[1].reasoning = "reasoning"
        rows[2].role = "system"
        rows[2].message_type = "node_end"
        rows[3].role = "tool"
        rows[3].content = "result"
        await session.commit()
        data = (await client.get(f"/api/v1/tasks/{task.id}?page_size=4")).json()
        assert len(data["messages"]) == 5
        assert [m["message_type"] for m in data["messages"]] == [
            "user_request", "reasoning", "text", "node_end", "tool",
        ]
        assert data["messages_cursor"] == 0
        assert data["messages_has_more"] is False

    async def create_project_and_chapter(self, client: AsyncClient) -> tuple[str, str]:
        project_response = await client.post("/api/v1/projects", data={"title": "测试项目"})
        assert project_response.status_code == status.HTTP_201_CREATED
        project_id = project_response.json()["id"]
        volumes_response = await client.get(f"/api/v1/projects/{project_id}/volumes")
        assert volumes_response.status_code == status.HTTP_200_OK
        volume_id = volumes_response.json()[0]["id"]

        chapter_response = await client.post(
            f"/api/v1/projects/{project_id}/chapters",
            json={
                "volume_id": volume_id,
                "title": "测试章节",
                "content": "测试内容",
            },
        )
        assert chapter_response.status_code == status.HTTP_201_CREATED
        chapter_id = chapter_response.json()["id"]
        return project_id, chapter_id

    async def create_agent_task(
        self,
        client: AsyncClient,
        session: AsyncSession,
        *,
        title: str = "Agent 任务",
        session_id: str | None = "session-task-api",
        mode: AgentMode = "agent",
    ):
        project_id, chapter_id = await self.create_project_and_chapter(client)
        task = await task_service.create_task(
            session,
            project_id=project_id,
            title=title,
            mode=mode,
            agent_session_id=session_id,
        )
        await session.commit()
        return task, project_id, chapter_id

    async def test_create_task_endpoint_is_removed(self, client: AsyncClient) -> None:
        response = await client.post(
            "/api/v1/tasks",
            json={
                "project_id": "project",
                "chapter_id": "chapter",
                "title": "legacy chat",
                "mode": "chat",
                "messages": [],
            },
        )

        assert response.status_code in {status.HTTP_404_NOT_FOUND, status.HTTP_405_METHOD_NOT_ALLOWED}

    async def test_get_task_uses_agent_runtime_projection_with_agent_mode(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, _chapter_id = await self.create_agent_task(client, session)
        await agent_run_repo.insert_message(
            session,
            session_id=task.agent_session_id or "",
            task_id=task.id,
            project_id=project_id,
            role="user",
            content="续写一段剧情",
            status="sent",
            metadata={"revision_id": "rev-task"},
        )
        await session.commit()

        response = await client.get(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["mode"] == "agent"
        assert data["id"] == task.id
        assert data["agent_session_id"] == task.agent_session_id
        assert data["messages"][0]["content"] == "续写一段剧情"
        assert data["messages"][0]["payload"] == {
            "kind": "user_request",
            "revision_id": "rev-task",
        }
        legacy_message_fields = {
            "event_type",
            "event_data",
            "checkpoint_id",
            "revision_id",
            "commit_ids",
            "is_checkpoint",
        }
        assert legacy_message_fields.isdisjoint(data["messages"][0])

    async def test_get_task_returns_persisted_token_usage(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)
        task.token_input = 123
        task.token_output = 45
        task.token_cache = 6
        task.context_input_tokens = 78
        task.cost = 0.28
        await session.commit()

        response = await client.get(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["token_input"] == 123
        assert data["token_output"] == 45
        assert data["token_cache"] == 6
        assert data["context_input_tokens"] == 78
        assert data["cost"] == 0.28

    async def test_get_task_returns_persisted_running_state(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)
        task.is_running = True
        await session.commit()

        response = await client.get(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_200_OK
        assert response.json()["is_running"] is True

    async def test_get_task_without_agent_session_returns_empty_messages(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(
            client,
            session,
            session_id=None,
        )

        response = await client.get(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["mode"] == "agent"
        assert data["messages"] == []
        assert "context_anchor" not in data

    async def test_list_tasks_has_agent_mode_field(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, chapter_id = await self.create_agent_task(client, session, title="任务 1")
        await task_service.create_task(
            session,
            project_id=project_id,
            title="任务 2",
            mode="agent",
            agent_session_id="session-task-api-2",
        )
        await session.commit()

        response = await client.get(f"/api/v1/projects/{project_id}/tasks")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["total"] == 2
        assert all(item["mode"] == "agent" for item in data["items"])
        assert {item["id"] for item in data["items"]} >= {task.id}

    async def test_list_tasks_returns_running_state(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, _chapter_id = await self.create_agent_task(client, session, title="任务 1")
        task.is_running = True
        await session.commit()

        response = await client.get(f"/api/v1/projects/{project_id}/tasks")

        assert response.status_code == status.HTTP_200_OK
        items = {item["id"]: item for item in response.json()["items"]}
        assert items[task.id]["is_running"] is True

    async def test_list_tasks_treats_pending_interrupt_as_running(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, _chapter_id = await self.create_agent_task(
            client,
            session,
            title="等待用户输入的任务",
        )
        task.is_running = False
        await session.commit()

        fake_checkpointer = AsyncMock()
        fake_checkpointer.aget_tuple.return_value = SimpleNamespace(
            pending_writes=[
                (
                    "task-write",
                    "__interrupt__",
                    [SimpleNamespace(value={"type": "ask_user"})],
                )
            ]
        )
        with patch(
            "app.api.routers.tasks.get_checkpointer",
            new=AsyncMock(return_value=fake_checkpointer),
        ):
            response = await client.get(f"/api/v1/projects/{project_id}/tasks")

        assert response.status_code == status.HTTP_200_OK
        items = {item["id"]: item for item in response.json()["items"]}
        assert items[task.id]["is_running"] is True

    async def test_list_tasks_ignores_pending_interrupt_for_cancelled_revision(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, _chapter_id = await self.create_agent_task(
            client,
            session,
            title="宸插彇娑堢殑浠诲姟",
        )
        revision = Revision(
            project_id=task.project_id,
            task_id=task.id,
            message="cancelled approval",
            agent_session_id=task.agent_session_id,
            revision_type="agent",
            status="cancelled",
            is_checkpoint=True,
            project_snapshot_title="Cancelled approval",
            project_snapshot_word_count=0,
            project_snapshot_chapter_count=0,
        )
        session.add(revision)
        await session.flush()
        task.current_revision_id = revision.id
        task.is_running = False
        session.add(task)
        await session.commit()

        fake_checkpointer = AsyncMock()
        fake_checkpointer.aget_tuple.return_value = SimpleNamespace(
            pending_writes=[
                (
                    "task-write",
                    "__interrupt__",
                    [SimpleNamespace(value={"type": "tool_approval"})],
                )
            ]
        )
        with patch(
            "app.api.routers.tasks.get_checkpointer",
            new=AsyncMock(return_value=fake_checkpointer),
        ):
            response = await client.get(f"/api/v1/projects/{project_id}/tasks")

        assert response.status_code == status.HTTP_200_OK
        items = {item["id"]: item for item in response.json()["items"]}
        assert items[task.id]["is_running"] is False

    async def test_list_tasks_rejects_removed_mode_query(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        _task, project_id, chapter_id = await self.create_agent_task(client, session, title="任务 1")
        await task_service.create_task(
            session,
            project_id=project_id,
            title="任务 2",
            mode="agent",
            agent_session_id="session-task-api-2",
        )
        await session.commit()

        response = await client.get(f"/api/v1/projects/{project_id}/tasks?mode=legacy")

        assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT

    async def test_update_task_does_not_accept_messages(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)

        response = await client.patch(
            f"/api/v1/tasks/{task.id}",
            json={"messages": [], "title": "新标题"},
        )

        assert response.status_code == 422

    async def test_update_task_metadata(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)

        response = await client.patch(
            f"/api/v1/tasks/{task.id}",
            json={"title": "新标题", "is_favorited": True},
        )

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["mode"] == "agent"
        assert data["title"] == "新标题"
        assert data["is_favorited"] is True
        assert data["messages"] == []
        assert "context_anchor" not in data

    async def test_delete_task(self, client: AsyncClient, session: AsyncSession) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)

        with patch(
            "app.api.routers.tasks.delete_checkpoints_for_thread",
            new=AsyncMock(return_value=2),
        ) as delete_checkpoints:
            with patch(
                "app.api.routers.tasks.delete_attachments_for_task",
                new=AsyncMock(return_value=1),
            ) as delete_attachments:
                response = await client.delete(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_204_NO_CONTENT
        delete_checkpoints.assert_awaited_once_with(task.agent_session_id)
        delete_attachments.assert_awaited_once_with(session, task_id=task.id)

        get_response = await client.get(f"/api/v1/tasks/{task.id}")
        assert get_response.status_code == status.HTTP_404_NOT_FOUND

    async def test_delete_task_cleans_runtime_data_but_keeps_audit_logs(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, project_id, _chapter_id = await self.create_agent_task(client, session)
        await create_child_run(
            session,
            parent_session_id=task.agent_session_id or "",
            parent_task_id=task.id,
            parent_thread_id=task.agent_session_id or "",
            child_thread_id="session-task-api:child:writer",
            agent_key="writer",
            dispatch_id="writer",
            tool_call_id="tool-writer",
            request={"task": "write", "input": {}, "metadata": {}},
        )
        await agent_run_repo.insert_message(
            session,
            session_id=task.agent_session_id or "",
            task_id=task.id,
            project_id=project_id,
            role="assistant",
            content="runtime message",
            status="completed",
        )
        session.add_all(
            [
                AgentContextCompaction(
                    session_id=task.agent_session_id or "",
                    task_id=task.id,
                    project_id=project_id,
                    start_seq=0,
                    end_seq=1,
                    summary="runtime summary",
                    trigger="manual",
                ),
                PlanRecord(id="plan-task", session_id=task.agent_session_id or ""),
                PlanTodoRecord(
                    id="todo-task",
                    plan_id="plan-task",
                    content="runtime todo",
                    sort_index=0,
                ),
                LLMAuditLog(
                    id="audit-task",
                    task_id=task.id,
                    session_id=task.agent_session_id,
                    project_id=project_id,
                    operation="build",
                    model_id="test-model",
                    status="success",
                ),
            ]
        )
        await session.commit()

        with patch(
            "app.api.routers.tasks.delete_checkpoints_for_thread",
            new=AsyncMock(return_value=0),
        ):
            response = await client.delete(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_204_NO_CONTENT
        for model in (
            AgentRunMessage,
            AgentChildRun,
            AgentChildRunRequest,
            AgentContextCompaction,
            PlanRecord,
            PlanTodoRecord,
        ):
            result = await session.execute(select(model))
            assert result.scalars().all() == []
        audit_result = await session.execute(
            select(LLMAuditLog).where(LLMAuditLog.id == "audit-task")
        )
        assert audit_result.scalar_one_or_none() is not None

    async def test_delete_task_deletes_descendant_subagent_checkpoints(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)
        parent_session_id = task.agent_session_id or ""
        child = await create_child_run(
            session,
            parent_session_id=parent_session_id,
            parent_task_id=task.id,
            parent_thread_id=parent_session_id,
            child_thread_id=f"{parent_session_id}:child:writer",
            agent_key="writer",
            dispatch_id="dispatch-writer",
            tool_call_id="tool-call-writer",
            request={"task": "write", "input": {}, "metadata": {}},
        )
        grandchild = await create_child_run(
            session,
            parent_session_id=child.child_thread_id,
            parent_task_id=task.id,
            parent_thread_id=child.child_thread_id,
            child_thread_id=f"{child.child_thread_id}:child:reviewer",
            agent_key="reviewer",
            dispatch_id="dispatch-reviewer",
            tool_call_id="tool-call-reviewer",
            request={"task": "review", "input": {}, "metadata": {}},
        )
        await session.commit()

        with patch(
            "app.api.routers.tasks.delete_checkpoints_for_thread",
            new=AsyncMock(return_value=2),
        ) as delete_checkpoints:
            response = await client.delete(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert delete_checkpoints.await_args_list == [
            ((grandchild.child_thread_id,), {}),
            ((child.child_thread_id,), {}),
            ((parent_session_id,), {}),
        ]

    async def test_delete_task_rejects_running_task(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        task, _project_id, _chapter_id = await self.create_agent_task(client, session)
        task.is_running = True
        await session.commit()

        with patch(
            "app.api.routers.tasks.delete_checkpoints_for_thread",
            new=AsyncMock(return_value=0),
        ) as delete_checkpoints:
            response = await client.delete(f"/api/v1/tasks/{task.id}")

        assert response.status_code == status.HTTP_409_CONFLICT
        assert response.json()["detail"] == "任务运行中，不能删除"
        delete_checkpoints.assert_not_awaited()

        get_response = await client.get(f"/api/v1/tasks/{task.id}")
        assert get_response.status_code == status.HTTP_200_OK

    async def test_delete_all_tasks_skips_running_tasks(
        self,
        client: AsyncClient,
        session: AsyncSession,
    ) -> None:
        running_task, project_id, chapter_id = await self.create_agent_task(
            client,
            session,
            title="运行中任务",
            session_id="session-running",
        )
        running_task.is_running = True
        idle_task = await task_service.create_task(
            session,
            project_id=project_id,
            title="已停止任务",
            mode="agent",
            agent_session_id="session-idle",
        )
        await agent_run_repo.insert_message(
            session,
            session_id="session-idle",
            task_id=idle_task.id,
            project_id=project_id,
            role="assistant",
            content="idle runtime message",
            status="completed",
        )
        await create_child_run(
            session,
            parent_session_id="session-idle",
            parent_task_id=idle_task.id,
            parent_thread_id="session-idle",
            child_thread_id="session-idle:child:writer",
            agent_key="writer",
            dispatch_id="idle-writer",
            tool_call_id="idle-tool-writer",
            request={"task": "write", "input": {}, "metadata": {}},
        )
        session.add_all(
            [
                AgentContextCompaction(
                    session_id="session-idle",
                    task_id=idle_task.id,
                    project_id=project_id,
                    start_seq=0,
                    end_seq=1,
                    summary="idle summary",
                    trigger="manual",
                ),
                PlanRecord(id="idle-plan", session_id="session-idle"),
                PlanTodoRecord(
                    id="idle-todo",
                    plan_id="idle-plan",
                    content="idle todo",
                    sort_index=0,
                ),
            ]
        )
        await session.commit()

        with patch(
            "app.api.routers.tasks.delete_checkpoints_for_thread",
            new=AsyncMock(return_value=2),
        ) as delete_checkpoints:
            response = await client.delete(f"/api/v1/projects/{project_id}/tasks")

        assert response.status_code == status.HTTP_200_OK
        assert response.json() == {
            "deleted_count": 1,
            "skipped_running_count": 1,
        }
        assert delete_checkpoints.await_args_list == [
            (("session-idle:child:writer",), {}),
            ((idle_task.agent_session_id,), {}),
        ]

        running_response = await client.get(f"/api/v1/tasks/{running_task.id}")
        idle_response = await client.get(f"/api/v1/tasks/{idle_task.id}")
        assert running_response.status_code == status.HTTP_200_OK
        assert idle_response.status_code == status.HTTP_404_NOT_FOUND
        for model in (
            AgentRunMessage,
            AgentChildRun,
            AgentChildRunRequest,
            AgentContextCompaction,
            PlanRecord,
            PlanTodoRecord,
        ):
            result = await session.execute(select(model))
            assert result.scalars().all() == []
