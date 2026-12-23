"""Real CRDT + Agent + SQL integration without any Node runtime or child process."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from pycrdt import create_update_message, handle_sync_message, XmlFragment, XmlText
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel import SQLModel

from app.collaboration import service
from app.collaboration.document import clone_document, text_of, replace_exact
from app.core.errors import ConflictError
from app.storage.models.chapter import Chapter
from app.storage.models.project import Project
from app.storage.models.volume import Volume
from app.storage.models.task import Task
from app.storage.models.revision import Revision
from app.storage.repos import setting_repo, commit_repo

pytestmark = pytest.mark.usefixtures("fast_checkpoint_sqlite")


@pytest_asyncio.fixture
async def collaboration(tmp_path, monkeypatch):
    from app.agent_runtime.tools.impls.chapter import edit_chapter as tool_module
    from app.storage import database
    from app import settings as settings_module
    from tests.model_registry import register_sqlmodel_models

    register_sqlmodel_models()
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/collaboration.db")
    async with engine.begin() as connection:
        await connection.run_sync(SQLModel.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def new_session():
        return factory()

    monkeypatch.setattr(database, "create_session", new_session)
    monkeypatch.setattr(tool_module, "create_session", new_session)
    monkeypatch.setattr(settings_module, "BACKEND_DATA_DIR", tmp_path)
    # A regression back to a Node sidecar must fail even when Node is installed.
    monkeypatch.setattr(
        asyncio,
        "create_subprocess_exec",
        AsyncMock(side_effect=AssertionError("No subprocess permitted")),
    )
    hub = service.CollaborationHub()
    monkeypatch.setattr(service, "hub", hub)
    try:
        await hub.resume()
        async with factory() as session:
            project = Project(title="Collaboration")
            session.add(project)
            await session.flush()
            volume = Volume(project_id=project.id, title="Volume", order=1)
            session.add(volume)
            await session.flush()
            chapter = Chapter(
                project_id=project.id,
                volume_id=volume.id,
                title="Chapter",
                content="Sunny morning\nThe end",
                order=1,
            )
            task = Task(
                project_id=project.id,
                title="Edit",
                mode="agent",
                agent_session_id="session",
            )
            session.add(chapter)
            session.add(task)
            await session.flush()
            revision = Revision(
                project_id=project.id,
                task_id=task.id,
                message="edit",
                agent_session_id="session",
                revision_type="agent",
                user_message_seq=1,
                project_snapshot_title=project.title,
            )
            session.add(revision)
            await setting_repo.upsert(session, service.SETTING_KEY, "true")
            record = await service.document_record(session, chapter.id)
            name = service.room_for(record)
            room = hub.get_room(name, await service.load_document(session, name))
            await service.persist_document(
                session, hub.snapshot(name), record_activity=False
            )
            await session.commit()
        state = {
            "project_id": project.id,
            "session_id": "session",
            "task_id": task.id,
            "current_revision_id": revision.id,
        }
        yield SimpleNamespace(
            hub=hub,
            factory=factory,
            name=name,
            room=room,
            chapter=chapter,
            revision=revision,
            tool=tool_module.EditChapterTool(_state=state),
        )
    finally:
        await hub.stop()
        await engine.dispose()


class Socket:
    def __init__(self, collaboration):
        self.collaboration = collaboration
        self.messages = []
        self.closed = False

    async def send_bytes(self, message):
        # Any published edit must already be readable through the business DB.
        if message[:2] == b"\x00\x02":
            async with self.collaboration.factory() as session:
                chapter = await session.get(Chapter, self.collaboration.chapter.id)
                assert chapter.content == text_of(self.collaboration.room.document)
        self.messages.append(message)

    async def close(self, **kwargs):
        self.closed = True


def attach(collaboration):
    socket = Socket(collaboration)
    client = service.Client(socket)
    collaboration.room.clients.add(client)
    return client, socket


async def test_human_and_agent_sync_rollback_and_recover_without_subprocess(
    collaboration,
):
    c = collaboration
    first, first_socket = attach(c)
    second, second_socket = attach(c)
    first_document = clone_document(c.room.document)
    second_document = clone_document(c.room.document)
    tail = first_document.get("default", type=XmlFragment).children[1].children[0]
    assert isinstance(tail, XmlText)
    tail.insert(len(tail), " and bells")
    await c.hub.handle_message(
        c.name,
        first,
        create_update_message(first_document.get_update(c.room.document.get_state())),
    )
    result = json.loads(
        await c.tool._execute(
            volume_ref={"type": "order", "value": 1},
            chapter_ref={"type": "order", "value": 1},
            old_content="Sunny morning",
            new_content="Rain everywhere",
        )
    )
    assert result["success"]
    for document, socket in [
        (first_document, first_socket),
        (second_document, second_socket),
    ]:
        for message in socket.messages:
            if message[:2] == b"\x00\x02":
                handle_sync_message(message[1:], document)
        assert text_of(document) == "Rain everywhere\nThe end and bells"
    async with c.factory() as session:
        commits = await commit_repo.list_by_revision(session, c.revision.id)
        assert commits[0].snapshot_content == "Sunny morning\nThe end and bells"
        assert commits[0].new_content == "Rain everywhere\nThe end and bells"
    # A later human tail edit must survive reversing the Agent's head edit.
    human = clone_document(c.room.document)
    replace_exact(human, "The end and bells", "The end and bells ring")
    await c.hub.handle_message(
        c.name,
        first,
        create_update_message(human.get_update(c.room.document.get_state())),
    )
    async with c.factory() as session:
        async with service.chapter_lock(c.chapter.id):
            result = await service.prepare_rollback(
                session,
                {
                    c.chapter.id: SimpleNamespace(
                        exists=True, content="Sunny morning\nThe end and bells",
                        title=c.chapter.title, volume_id=c.chapter.volume_id, order=c.chapter.order,
                    )
                },
                [c.revision],
            )
            assert (
                result[c.chapter.id]["content"]
                == "Sunny morning\nThe end and bells ring"
            )
            assert text_of(c.room.document).startswith("Rain everywhere")
            await session.commit()
            await service.publish_committed_updates(session)
    assert text_of(c.room.document) == "Sunny morning\nThe end and bells ring"
    await c.hub.stop()
    recovered = service.CollaborationHub()
    async with c.factory() as session:
        room = recovered.get_room(c.name, await service.load_document(session, c.name))
    assert text_of(room.document) == "Sunny morning\nThe end and bells ring"


async def test_separate_rollback_preserves_human_edit_between_agent_changes(collaboration):
    c = collaboration
    client, _ = attach(c)
    for old, new in [("Sunny morning", "Rain everywhere"), ("Rain everywhere", "Cloudy skies")]:
        result = json.loads(await c.tool._execute(
            volume_ref={"type": "order", "value": 1},
            chapter_ref={"type": "order", "value": 1},
            old_content=old, new_content=new,
        ))
        assert result["success"]
        if old == "Sunny morning":
            human = clone_document(c.room.document)
            replace_exact(human, "The end", "The end and bells")
            await c.hub.handle_message(
                c.name, client, create_update_message(human.get_update(c.room.document.get_state()))
            )
    snapshot = SimpleNamespace(
        exists=True, content="Sunny morning\nThe end", title=c.chapter.title,
        volume_id=c.chapter.volume_id, order=c.chapter.order,
    )
    async with c.factory() as session:
        async with service.chapter_lock(c.chapter.id):
            result = await service.prepare_rollback(session, {c.chapter.id: snapshot}, [c.revision])
            assert result[c.chapter.id]["content"] == "Sunny morning\nThe end and bells"
            await session.commit()
            await service.publish_committed_updates(session)
    assert text_of(c.room.document) == "Sunny morning\nThe end and bells"


async def test_conflicting_human_edit_can_be_fully_rolled_back(collaboration):
    c = collaboration
    client, _ = attach(c)
    result = json.loads(await c.tool._execute(
        volume_ref={"type": "order", "value": 1},
        chapter_ref={"type": "order", "value": 1},
        old_content="Sunny morning", new_content="Rain everywhere",
    ))
    assert result["success"]
    human = clone_document(c.room.document)
    replace_exact(human, "Rain everywhere", "My rainy morning")
    await c.hub.handle_message(
        c.name, client, create_update_message(human.get_update(c.room.document.get_state()))
    )
    snapshot = SimpleNamespace(
        exists=True, content="Sunny morning\nThe end", title=c.chapter.title,
        volume_id=c.chapter.volume_id, order=c.chapter.order,
    )
    async with c.factory() as session:
        async with service.chapter_lock(c.chapter.id):
            with pytest.raises(ConflictError):
                await service.prepare_rollback(session, {c.chapter.id: snapshot}, [c.revision])
            assert text_of(c.room.document) == "My rainy morning\nThe end"
            result = await service.prepare_rollback(
                session, {c.chapter.id: snapshot}, [c.revision], mode="full"
            )
            assert result[c.chapter.id]["content"] == snapshot.content
            await session.commit()
            await service.publish_committed_updates(session)
    assert text_of(c.room.document) == snapshot.content


async def test_full_rollback_evicts_deleted_chapter_after_commit(collaboration):
    c = collaboration
    _, socket = attach(c)
    snapshot = SimpleNamespace(exists=False)
    async with c.factory() as session:
        async with service.chapter_lock(c.chapter.id):
            with pytest.raises(ConflictError):
                await service.prepare_rollback(session, {c.chapter.id: snapshot}, [c.revision])
            await service.prepare_rollback(session, {c.chapter.id: snapshot}, [c.revision], mode="full")
            await session.delete(await session.get(Chapter, c.chapter.id))
            assert not socket.closed
            await session.commit()
            await service.publish_committed_updates(session)
    assert socket.closed
    assert c.name not in c.hub.rooms


async def test_failed_save_is_not_published_and_can_be_retried(
    collaboration, monkeypatch
):
    c = collaboration
    client, socket = attach(c)
    human = clone_document(c.room.document)
    replace_exact(human, "Sunny morning", "New morning")
    update = create_update_message(human.get_update(c.room.document.get_state()))
    original = service.persist_document
    monkeypatch.setattr(
        service, "persist_document", AsyncMock(side_effect=RuntimeError("write failed"))
    )
    with pytest.raises(RuntimeError, match="write failed"):
        await c.hub.handle_message(c.name, client, update)
    assert text_of(c.room.document) == "Sunny morning\nThe end"
    assert not socket.messages
    async with c.factory() as session:
        assert (
            await session.get(Chapter, c.chapter.id)
        ).content == "Sunny morning\nThe end"
    monkeypatch.setattr(service, "persist_document", original)
    await c.hub.handle_message(c.name, client, update)
    assert text_of(c.room.document) == "New morning\nThe end"


async def test_disabled_collaboration_refuses_pending_updates(collaboration):
    c = collaboration
    client, _ = attach(c)
    human = clone_document(c.room.document)
    replace_exact(human, "Sunny morning", "New morning")
    update = create_update_message(human.get_update(c.room.document.get_state()))
    await c.hub.pause()
    with pytest.raises(service.ConflictError):
        await c.hub.handle_message(c.name, client, update)
    async with c.factory() as session:
        assert (
            await session.get(Chapter, c.chapter.id)
        ).content == "Sunny morning\nThe end"


async def test_enabling_collaboration_needs_no_node_process_or_new_listener(
    tmp_path, monkeypatch
):
    import shutil
    import socket
    import subprocess
    from unittest.mock import Mock
    from app import settings as settings_module

    monkeypatch.setattr(settings_module, "BACKEND_DATA_DIR", tmp_path)
    monkeypatch.setattr(shutil, "which", Mock(return_value=None))
    forbidden = Mock(side_effect=AssertionError("No process or listener permitted"))
    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", forbidden)
    monkeypatch.setattr(socket.socket, "bind", forbidden)
    hub = service.CollaborationHub()
    try:
        await hub.resume()
        assert hub.started and not hub.paused
        await hub.pause()
        assert hub.paused
        forbidden.assert_not_called()
    finally:
        await hub.stop()


async def test_rollback_preview_only_flags_interleaved_user_edits(collaboration):
    from app.agent_runtime.revisions import preview_rollback_for_session

    c = collaboration
    client, _ = attach(c)

    # 1. No Agent chapter edits yet -> not interleaved
    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is False
        assert preview.affected_chapters == []
        assert preview.interleaved_chapters == []

    # 2. Human edits before Agent edit, then Agent edits with no subsequent human edit
    before_human = clone_document(c.room.document)
    replace_exact(before_human, "The end", "The end and bells")
    await c.hub.handle_message(
        c.name,
        client,
        create_update_message(before_human.get_update(c.room.document.get_state())),
    )
    result = json.loads(
        await c.tool._execute(
            volume_ref={"type": "order", "value": 1},
            chapter_ref={"type": "order", "value": 1},
            old_content="Sunny morning",
            new_content="Rain everywhere",
        )
    )
    assert result["success"]

    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is False
        assert preview.affected_chapters == [c.chapter.id]
        assert preview.interleaved_chapters == []

    # 3. Human edits after Agent edit -> interleaved!
    after_human = clone_document(c.room.document)
    replace_exact(after_human, "The end and bells", "The end and bells ring")
    await c.hub.handle_message(
        c.name,
        client,
        create_update_message(after_human.get_update(c.room.document.get_state())),
    )

    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is True
        assert preview.interleaved_chapters == [c.chapter.id]

    # 4. Collaboration disabled -> preview reports False
    async with c.factory() as session:
        await setting_repo.upsert(session, service.SETTING_KEY, "false")
        await session.commit()
    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is False


async def test_rollback_preview_flags_human_edit_between_agent_edits(collaboration):
    from app.agent_runtime.revisions import preview_rollback_for_session

    c = collaboration
    client, _ = attach(c)
    for old, new in [
        ("Sunny morning", "Rain everywhere"),
        ("Rain everywhere", "Cloudy skies"),
    ]:
        result = json.loads(
            await c.tool._execute(
                volume_ref={"type": "order", "value": 1},
                chapter_ref={"type": "order", "value": 1},
                old_content=old,
                new_content=new,
            )
        )
        assert result["success"]
        if old == "Sunny morning":
            human = clone_document(c.room.document)
            replace_exact(human, "The end", "The end and bells")
            await c.hub.handle_message(
                c.name,
                client,
                create_update_message(human.get_update(c.room.document.get_state())),
            )

    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is True
        assert preview.interleaved_chapters == [c.chapter.id]


async def test_clean_agent_created_chapter_is_not_interleaved_and_rolls_back_cleanly(
    collaboration, monkeypatch
):
    from app.agent_runtime.revisions import (
        preview_rollback_for_session,
        rollback_revision_for_session,
    )
    from app.agent_runtime.tools.impls.chapter import write_chapter as write_module

    c = collaboration

    async def new_session():
        return c.factory()

    monkeypatch.setattr(write_module, "create_session", new_session)
    writer = write_module.WriteChapterTool(
        _state={
            "project_id": c.chapter.project_id,
            "session_id": "session",
            "task_id": c.revision.task_id,
            "current_revision_id": c.revision.id,
        }
    )
    created = json.loads(
        await writer._execute(
            volume_ref={"type": "order", "value": 1},
            title="New Chapter",
            content="Fresh AI draft",
        )
    )
    assert created["success"]
    async with c.factory() as session:
        from app.storage.repos import chapter_repo

        chapters = await chapter_repo.list_metadata_by_project(session, c.chapter.project_id)
        new_chapter_id = next(item.id for item in chapters if item.title == "New Chapter")

    # Untouched by human -> preview is False and separate rollback removes it cleanly.
    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is False
        assert preview.affected_chapters == [new_chapter_id]

    # Once human edits the newly created chapter -> preview is True and separate rollback rejects.
    async with c.factory() as session:
        record = await service.document_record(session, new_chapter_id)
        room_name = service.room_for(record)
        saved = await service.load_document(session, room_name)
        new_room = c.hub.get_room(room_name, saved)
        await service.persist_document(
            session, c.hub.snapshot(room_name), record_activity=False
        )
        await session.commit()

    client = service.Client(Socket(c))
    new_room.clients.add(client)
    human = clone_document(new_room.document)
    replace_exact(human, "Fresh AI draft", "Fresh AI draft + human edit")
    await c.hub.handle_message(
        room_name,
        client,
        create_update_message(human.get_update(new_room.document.get_state())),
    )

    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is True
        assert preview.interleaved_chapters == [new_chapter_id]
        with pytest.raises(ConflictError):
            await rollback_revision_for_session(
                session,
                agent_session_id="session",
                revision_id=c.revision.id,
                mode="separate",
            )

    # If human reverts their edit back to AI draft, preview is False and separate rollback deletes cleanly.
    revert = clone_document(new_room.document)
    replace_exact(revert, "Fresh AI draft + human edit", "Fresh AI draft")
    await c.hub.handle_message(
        room_name,
        client,
        create_update_message(revert.get_update(new_room.document.get_state())),
    )
    async with c.factory() as session:
        preview = await preview_rollback_for_session(
            session, agent_session_id="session", revision_id=c.revision.id
        )
        assert preview.has_interleaved_edits is False
        await rollback_revision_for_session(
            session,
            agent_session_id="session",
            revision_id=c.revision.id,
            mode="separate",
        )
        await session.commit()
        await service.publish_committed_updates(session)
        assert await session.get(Chapter, new_chapter_id) is None


async def test_windows_collaboration_lock_does_not_grow_on_repeated_starts(
    tmp_path, monkeypatch
):
    import sys
    import types
    from app import settings as settings_module

    calls = []
    fake_msvcrt = types.SimpleNamespace(
        LK_NBLCK=2,
        locking=lambda fd, mode, nbytes: calls.append((fd, mode, nbytes)),
    )
    monkeypatch.setattr(settings_module, "BACKEND_DATA_DIR", tmp_path)
    monkeypatch.setattr(service.os, "name", "nt")
    monkeypatch.setitem(sys.modules, "msvcrt", fake_msvcrt)

    lock_path = tmp_path / ".collaboration.lock"
    for _ in range(3):
        hub = service.CollaborationHub()
        await hub.start()
        await hub.stop()

    assert len(calls) == 3
    assert lock_path.read_bytes() == b"0"


async def test_collaboration_lock_conflict_logs_path_and_keeps_error_generic(
    tmp_path, monkeypatch
):
    from app import settings as settings_module

    logged = []
    monkeypatch.setattr(settings_module, "BACKEND_DATA_DIR", tmp_path)
    monkeypatch.setattr(
        service.logger,
        "error",
        lambda msg, *args: logged.append(msg.format(*args)),
    )
    first = service.CollaborationHub()
    second = service.CollaborationHub()
    await first.start()
    try:
        with pytest.raises(service.ConflictError) as exc_info:
            await second.start()
        assert str(exc_info.value) == "协同编辑只支持单个后端进程"
        assert any(".collaboration.lock" in entry for entry in logged)
    finally:
        await first.stop()

