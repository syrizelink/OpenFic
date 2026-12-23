"""Yjs-compatible collaboration and transactional persistence inside FastAPI."""

import asyncio
import base64
from contextlib import AsyncExitStack, asynccontextmanager
from difflib import SequenceMatcher
import json
import os
from typing import Any, Literal
from dataclasses import dataclass, field

from fastapi import WebSocket
from pycrdt import (
    Doc,
    Awareness,
    Text,
    XmlFragment,
    create_update_message,
    handle_sync_message,
    read_message,
    write_message,
    create_awareness_message,
)

from app.collaboration.document import (
    new_document,
    clone_document,
    text_of,
    replace_exact,
    replace_range,
    restore_ranges,
)
from app.collaboration.markdown_document import (
    clone_markdown_document,
    markdown_text_of,
    new_markdown_document,
    replace_markdown_content,
    replace_markdown_exact,
)

from loguru import logger
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from app.core.errors import ConflictError, NotFoundError
from app.storage.models.chapter_collaboration import ChapterCollaboration
from app.storage.models.document_collaboration import DocumentCollaboration
from app.storage.models.setting import Setting
from app.storage.repos import (
    chapter_repo,
    character_repo,
    note_repo,
    world_info_entry_repo,
)

SETTING_KEY = "human_ai_collaboration"
MARKDOWN_ENTITY_TYPES = frozenset({"note", "world_entry", "character"})
_locks: dict[str, asyncio.Lock] = {}


def chapter_lock(chapter_id: str) -> asyncio.Lock:
    return _locks.setdefault(chapter_id, asyncio.Lock())


def document_lock(entity_type: str, entity_id: str) -> asyncio.Lock:
    if entity_type == "chapter":
        return chapter_lock(entity_id)
    return _locks.setdefault(f"{entity_type}:{entity_id}", asyncio.Lock())


def parse_room_name(name: str) -> tuple[str, str, str]:
    parts = name.split(":")
    if len(parts) == 2 and parts[0] and parts[1]:
        return "chapter", parts[0], parts[1]
    if (
        len(parts) == 3
        and parts[0] in MARKDOWN_ENTITY_TYPES
        and parts[1]
        and parts[2]
    ):
        return parts[0], parts[1], parts[2]
    raise ValueError("无效的协同房间标识")


def room_kind_for(name: str) -> Literal["chapter", "markdown"]:
    entity_type, _, _ = parse_room_name(name)
    return "chapter" if entity_type == "chapter" else "markdown"


async def is_enabled(session: AsyncSession) -> bool:
    value = await session.scalar(
        select(col(Setting.value)).where(col(Setting.key) == SETTING_KEY)
    )
    return value is None or value == "true"


async def document_record(
    session: AsyncSession, chapter_id: str
) -> ChapterCollaboration:
    chapter = await chapter_repo.get_by_id(session, chapter_id)
    if chapter is None:
        raise NotFoundError("章节不存在")
    record = await session.get(ChapterCollaboration, chapter_id)
    if record is None:
        record = ChapterCollaboration(chapter_id=chapter_id)
        session.add(record)
        await session.flush()
    return record


def room_for(record: ChapterCollaboration) -> str:
    return f"{record.chapter_id}:{record.epoch}"


async def load_document(session: AsyncSession, room: str) -> dict:
    chapter_id, epoch = room.split(":", 1)
    record = await session.get(ChapterCollaboration, chapter_id)
    chapter = await chapter_repo.get_by_id(session, chapter_id)
    if record is None or record.epoch != epoch or chapter is None:
        raise ConflictError("协同文档已失效，请重新打开章节")
    return {
        "state": base64.b64encode(record.state).decode() if record.state else None,
        "content": chapter.content,
        "version": record.version,
    }


async def persist_document(
    session: AsyncSession,
    data: dict,
    *,
    record_activity: bool = True,
    word_count: int | None = None,
) -> None:
    from app.storage.services import chapter_service

    chapter_id, epoch = data["room"].split(":", 1)
    record = await session.get(ChapterCollaboration, chapter_id, populate_existing=True)
    if record is None or record.epoch != epoch:
        raise ConflictError("协同文档已失效")
    if data["version"] <= record.version and record.state is not None:
        return
    state = (
        data["state_bytes"]
        if isinstance(data.get("state_bytes"), (bytes, bytearray))
        else base64.b64decode(data["state"], validate=True)
    )
    if len(state) > 8 * 1024 * 1024:
        raise ValueError("协同文档状态过大")
    record.state = state
    record.version = data["version"]
    session.add(record)
    session.info["collaboration_write"] = True
    try:
        await chapter_service.update_chapter(
            session,
            chapter_id,
            content=data["content"],
            word_count=word_count,
            record_activity=record_activity,
        )
        await session.flush()
    finally:
        session.info.pop("collaboration_write", None)


async def _get_markdown_entity_content(
    session: AsyncSession, entity_type: str, entity_id: str
) -> str | None:
    if entity_type == "note":
        note = await note_repo.get_by_id(session, entity_id)
        return None if note is None else note.content
    if entity_type == "world_entry":
        entry = await world_info_entry_repo.get_by_id(session, entity_id)
        return None if entry is None else entry.content
    if entity_type == "character":
        character = await character_repo.get_by_id(session, entity_id)
        return None if character is None else character.description
    raise ValueError(f"不支持的协同文档类型: {entity_type}")


async def markdown_document_record(
    session: AsyncSession, entity_type: str, entity_id: str
) -> DocumentCollaboration:
    if entity_type not in MARKDOWN_ENTITY_TYPES:
        raise ValueError(f"不支持的协同文档类型: {entity_type}")
    content = await _get_markdown_entity_content(session, entity_type, entity_id)
    if content is None:
        raise NotFoundError("文档不存在")
    record = await session.get(DocumentCollaboration, (entity_type, entity_id))
    if record is None:
        record = DocumentCollaboration(entity_type=entity_type, entity_id=entity_id)
        session.add(record)
        await session.flush()
    return record


def markdown_room_for(record: DocumentCollaboration) -> str:
    return f"{record.entity_type}:{record.entity_id}:{record.epoch}"


async def load_markdown_document(session: AsyncSession, room: str) -> dict:
    entity_type, entity_id, epoch = parse_room_name(room)
    if entity_type not in MARKDOWN_ENTITY_TYPES:
        raise ValueError("无效的 Markdown 协同房间")
    record = await session.get(DocumentCollaboration, (entity_type, entity_id))
    content = await _get_markdown_entity_content(session, entity_type, entity_id)
    if record is None or record.epoch != epoch or content is None:
        raise ConflictError("协同文档已失效，请重新打开文档")
    return {
        "state": base64.b64encode(record.state).decode() if record.state else None,
        "content": content,
        "version": record.version,
    }


async def persist_markdown_document(
    session: AsyncSession,
    data: dict,
    *,
    token_count: int | None = None,
) -> None:
    from app.storage.services import (
        character_service,
        note_service,
        world_info_entry_service,
    )

    entity_type, entity_id, epoch = parse_room_name(data["room"])
    if entity_type not in MARKDOWN_ENTITY_TYPES:
        raise ValueError("无效的 Markdown 协同房间")
    record = await session.get(
        DocumentCollaboration,
        (entity_type, entity_id),
        populate_existing=True,
    )
    if record is None or record.epoch != epoch:
        raise ConflictError("协同文档已失效")
    if data["version"] <= record.version and record.state is not None:
        return
    state = (
        data["state_bytes"]
        if isinstance(data.get("state_bytes"), (bytes, bytearray))
        else base64.b64decode(data["state"], validate=True)
    )
    if len(state) > 8 * 1024 * 1024:
        raise ValueError("协同文档状态过大")
    record.state = state
    record.version = data["version"]
    session.add(record)
    session.info["collaboration_write"] = True
    try:
        if entity_type == "note":
            await note_service.update_note(
                session, entity_id, content=data["content"]
            )
        elif entity_type == "world_entry":
            await world_info_entry_service.update_entry(
                session,
                entity_id,
                content=data["content"],
                token_count=(
                    token_count
                    if token_count is not None
                    else world_info_entry_service._calculate_token_count(data["content"])
                ),
            )
        elif entity_type == "character":
            await character_service.update_character(
                session, entity_id, description=data["content"]
            )
        await session.flush()
    finally:
        session.info.pop("collaboration_write", None)


@dataclass(eq=False)
class Client:
    socket: WebSocket
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    awareness_ids: set[int] = field(default_factory=set)

    async def send(self, message: bytes) -> None:
        async with self.send_lock:
            await asyncio.wait_for(self.socket.send_bytes(message), 5)


@dataclass
class Room:
    document: Doc
    version: int
    kind: Literal["chapter", "markdown"] = "chapter"
    clients: set[Client] = field(default_factory=set)
    awareness: Awareness = field(init=False)

    def __post_init__(self) -> None:
        self.awareness = Awareness(self.document)
        self.awareness.set_local_state(None)


def control_message(message: dict) -> bytes:
    return b"\x04" + write_message(json.dumps(message, ensure_ascii=False).encode())


def _content_fingerprint(content: str) -> str:
    raw = content.encode("utf-8")
    h1 = 0x811C9DC5
    h2 = 0x9E3779B9
    for byte in raw:
        h1 = ((h1 ^ byte) * 0x01000193) & 0xFFFFFFFF
        h2 = ((h2 ^ byte) * 0x85EBCA6B) & 0xFFFFFFFF
    return f"{len(raw)}:{h1:08x}{h2:08x}"


class CollaborationHub:
    """Own documents inside FastAPI; no subprocess, extra listener or external service."""

    def __init__(self) -> None:
        self.rooms: dict[str, Room] = {}
        self.paused = False
        self.started = False
        self._lease = None

    async def start(self) -> None:
        if self.started:
            return
        from app.settings import BACKEND_DATA_DIR

        BACKEND_DATA_DIR.mkdir(parents=True, exist_ok=True)
        lock_path = BACKEND_DATA_DIR / ".collaboration.lock"
        lease = lock_path.open("a+b")
        try:
            if os.name == "nt":
                import msvcrt

                lease.seek(0, os.SEEK_END)
                if lease.tell() == 0:
                    lease.write(b"0")
                    lease.flush()
                lease.seek(0)
                msvcrt.locking(lease.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lease.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            lease.close()
            logger.error(
                "Failed to acquire collaboration lock file {}: {}",
                lock_path,
                exc,
            )
            raise ConflictError("协同编辑只支持单个后端进程") from exc
        self._lease = lease
        self.started = True
        self.paused = False

    async def resume(self) -> None:
        await self.start()
        self.paused = False

    async def pause(self) -> None:
        self.paused = True
        # Accepted updates are committed before broadcasting, so no flush is needed.
        async with AsyncExitStack() as stack:
            lock_keys = sorted(
                {parse_room_name(name)[:2] for name in list(self.rooms)}
            )
            for entity_type, entity_id in lock_keys:
                await stack.enter_async_context(document_lock(entity_type, entity_id))
            rooms = list(self.rooms.values())
            self.rooms.clear()
        for room in rooms:
            for client in list(room.clients):
                try:
                    await client.socket.close(code=1012)
                except (RuntimeError, OSError):
                    pass
            room.clients.clear()

    async def stop(self) -> None:
        await self.pause()
        if self._lease is not None:
            self._lease.close()
            self._lease = None
        self.started = False

    def _new_doc(
        self,
        kind: Literal["chapter", "markdown"],
        content: str = "",
        state: bytes | None = None,
    ) -> Doc:
        if kind == "markdown":
            return new_markdown_document(content, state)
        return new_document(content, state)

    def _doc_text(self, kind: Literal["chapter", "markdown"], document: Doc) -> str:
        if kind == "markdown":
            return markdown_text_of(document)
        return text_of(document)

    def get_room(self, name: str, saved: dict) -> Room:
        if name not in self.rooms:
            kind = room_kind_for(name)
            state = base64.b64decode(saved["state"]) if saved["state"] else None
            self.rooms[name] = Room(
                self._new_doc(kind, saved["content"], state),
                saved["version"],
                kind=kind,
            )
        return self.rooms[name]

    def snapshot(
        self, name: str, document: Doc | None = None, version: int | None = None
    ) -> dict:
        room = self.rooms.get(name)
        kind = room.kind if room is not None else room_kind_for(name)
        if document is None:
            if room is None:
                raise KeyError(name)
            document = room.document
        if version is None:
            if room is None:
                raise KeyError(name)
            version = room.version
        return {
            "room": name,
            "state": base64.b64encode(document.get_update()).decode(),
            "content": self._doc_text(kind, document),
            "version": version,
        }

    def prepare(
        self,
        name: str,
        saved: dict,
        *,
        old_content: str | None = None,
        new_content: str | None = None,
        replace_all: bool = False,
        edits: list[dict] | None = None,
        content: str | None = None,
    ) -> dict:
        if self.paused:
            raise ConflictError("协同编辑已暂停")
        room = self.rooms.get(name)
        kind = room.kind if room is not None else room_kind_for(name)
        if room is not None:
            candidate = (
                clone_markdown_document(room.document)
                if kind == "markdown"
                else clone_document(room.document)
            )
            next_version = max(room.version, saved["version"]) + 1
        else:
            state = base64.b64decode(saved["state"]) if saved["state"] else None
            candidate = self._new_doc(kind, saved["content"], state)
            next_version = saved["version"] + 1
        before = self._doc_text(kind, candidate)
        if kind == "markdown":
            if content is not None:
                replace_markdown_content(candidate, content)
            elif old_content is not None and new_content is not None:
                replace_markdown_exact(candidate, old_content, new_content, replace_all)
            else:
                raise ValueError("缺少文档编辑内容")
        else:
            if content is not None:
                replace_range(candidate, 0, len(before), content)
            elif edits is not None:
                restore_ranges(candidate, edits)
            elif old_content is not None and new_content is not None:
                replace_exact(candidate, old_content, new_content, replace_all)
            else:
                raise ValueError("缺少章节编辑内容")
        return {**self.snapshot(name, candidate, next_version), "before": before}

    async def broadcast(self, room: Room, message: bytes) -> None:
        async def deliver(client: Client) -> None:
            try:
                await client.send(message)
            except Exception:
                room.clients.discard(client)
                try:
                    await client.socket.close(code=1011)
                except (RuntimeError, OSError):
                    pass

        await asyncio.gather(*(deliver(client) for client in list(room.clients)))

    async def acknowledge(
        self,
        room: Room,
        client: Client | None = None,
        *,
        content: str | None = None,
    ) -> None:
        content_value = (
            content if content is not None else self._doc_text(room.kind, room.document)
        )
        message = control_message(
            {
                "type": "saved",
                "content_hash": _content_fingerprint(content_value),
                "vector": list(room.document.get_state()),
            }
        )
        if client is not None:
            await client.send(message)
        else:
            await self.broadcast(room, message)

    async def publish(self, data: dict) -> None:
        room = self.rooms.get(data["room"])
        if room is None:
            # New connections load the committed state from the business database.
            return
        update = data.get("delta")
        if not isinstance(update, (bytes, bytearray)):
            raw_state = (
                data["state_bytes"]
                if isinstance(data.get("state_bytes"), (bytes, bytearray))
                else base64.b64decode(data["state"])
            )
            candidate = self._new_doc(room.kind, state=bytes(raw_state))
            update = candidate.get_update(room.document.get_state())
        else:
            update = bytes(update)
        room.document.apply_update(update)
        room.version = max(room.version, data["version"])
        await self.broadcast(room, create_update_message(update))
        await self.acknowledge(room, content=data.get("content"))

    async def evict(self, name: str) -> None:
        room = self.rooms.pop(name, None)
        if room is not None:
            for client in list(room.clients):
                try:
                    await client.socket.close(code=1012)
                except (RuntimeError, OSError):
                    pass

    async def handle_message(self, name: str, client: Client, message: bytes) -> None:
        from app.storage.database import create_session
        from app.background.jobs.service import commit_and_notify

        if not message or len(message) > 8 * 1024 * 1024:
            raise ValueError("无效或过大的协同消息")
        entity_type, entity_id, _ = parse_room_name(name)
        async with document_lock(entity_type, entity_id):
            if self.paused or name not in self.rooms:
                raise ConflictError("协同编辑已关闭")
            room = self.rooms[name]
            if message[0] == 1:
                previous_ids = set(room.awareness.states)
                room.awareness.apply_awareness_update(read_message(message[1:]), client)
                client.awareness_ids.update(set(room.awareness.states) - previous_ids)
                await self.broadcast(room, message)
                return
            if message[0] == 3:
                await client.send(
                    create_awareness_message(
                        room.awareness.encode_awareness_update(
                            list(room.awareness.states)
                        )
                    )
                )
                return
            if message[0] == 4:
                if json.loads(read_message(message[1:])) != {"type": "flush"}:
                    raise ValueError("无效的协同消息")
                await self.acknowledge(room, client)
                return
            if message[0] != 0 or len(message) < 2 or message[1] not in (0, 1, 2):
                raise ValueError("无效的同步消息")
            if message[1] == 0:
                reply = handle_sync_message(message[1:], room.document)
                if reply is not None:
                    await client.send(reply)
                return
            previous_state = room.document.get_update()
            candidate = (
                Doc({"markdown": Text()})
                if room.kind == "markdown"
                else Doc({"default": XmlFragment()})
            )
            candidate.apply_update(previous_state)
            handle_sync_message(message[1:], candidate)
            candidate_state = candidate.get_update()
            if candidate_state == previous_state:
                await self.acknowledge(room, client)
                return
            content = self._doc_text(room.kind, candidate)
            delta = candidate.get_update(room.document.get_state())
            data = {
                "room": name,
                "state_bytes": candidate_state,
                "delta": delta,
                "content": content,
                "version": room.version + 1,
            }
            session = await create_session()
            try:
                if not await is_enabled(session):
                    raise ConflictError("协同编辑已关闭")
                if room.kind == "markdown":
                    await load_markdown_document(session, name)
                    await persist_markdown_document(session, data)
                else:
                    await load_document(session, name)
                    await persist_document(session, data)
                await commit_and_notify(session)
                # Publication follows the successful binary + text snapshot transaction.
                await self.publish(data)
            except BaseException:
                await session.rollback()
                raise
            finally:
                await session.close()


hub = CollaborationHub()


async def edit_chapter(
    session: AsyncSession,
    chapter_id: str,
    *,
    word_count: int | None = None,
    **edit: Any,
) -> dict:
    await hub.start()
    record = await document_record(session, chapter_id)
    # The caller holds the per-chapter lock until the binary state and revision
    # are committed. No external process or second database connection is used.
    saved = await load_document(session, room_for(record))
    result = hub.prepare(room_for(record), saved, **edit)
    await persist_document(
        session, result, record_activity=False, word_count=word_count
    )
    session.info.setdefault("collaboration_updates", []).append(result)
    return result


async def edit_markdown_document(
    session: AsyncSession,
    entity_type: str,
    entity_id: str,
    *,
    token_count: int | None = None,
    **edit: Any,
) -> dict:
    await hub.start()
    record = await markdown_document_record(session, entity_type, entity_id)
    room = markdown_room_for(record)
    saved = await load_markdown_document(session, room)
    result = hub.prepare(room, saved, **edit)
    await persist_markdown_document(session, result, token_count=token_count)
    session.info.setdefault("collaboration_updates", []).append(result)
    return result


async def cleanup_markdown_documents(
    session: AsyncSession, entity_type: str, entity_ids: list[str]
) -> None:
    if not entity_ids:
        return
    result = await session.execute(
        select(DocumentCollaboration).where(
            col(DocumentCollaboration.entity_type) == entity_type,
            col(DocumentCollaboration.entity_id).in_(entity_ids),
        )
    )
    records = list(result.scalars().all())
    if not records:
        return
    evictions = session.info.setdefault("collaboration_evictions", [])
    for record in records:
        room = markdown_room_for(record)
        if room not in evictions:
            evictions.append(room)
        await session.delete(record)


async def guard_legacy_markdown_write(
    session: AsyncSession, entity_type: str, entity_id: str
) -> None:
    if isinstance(session.info, dict) and session.info.get("collaboration_write"):
        return
    with session.no_autoflush:
        if await is_enabled(session):
            raise ConflictError("协同编辑已开启，正文必须通过共享文档修改，请重新打开文档")
        record = await session.get(DocumentCollaboration, (entity_type, entity_id))
        if record is not None:
            await session.delete(record)


async def publish_committed_updates(session: AsyncSession) -> None:
    info = getattr(session, "info", None)
    if not isinstance(info, dict):
        return
    for room in info.pop("collaboration_evictions", []):
        await hub.evict(room)
    for data in info.pop("collaboration_updates", []):
        try:
            await hub.publish(data)
        except Exception:
            # SQL already owns the durable update. A fresh worker loads that state.
            logger.exception("Could not publish committed collaboration update")
            await hub.evict(data["room"])


@asynccontextmanager
async def rollback_guard(session: AsyncSession, revision_id: str):
    async with AsyncExitStack() as stack:
        if await is_enabled(session):
            from app.storage.repos import revision_repo, world_info_repo

            revision = await revision_repo.get_by_id(session, revision_id)
            if revision is not None:
                lock_keys: list[tuple[str, str]] = []
                chapters = await chapter_repo.list_metadata_by_project(
                    session, revision.project_id
                )
                lock_keys.extend(("chapter", item.id) for item in chapters)
                notes = await note_repo.list_by_project(
                    session, revision.project_id, include_hidden=True
                )
                lock_keys.extend(("note", item.id) for item in notes)
                characters = await character_repo.list_all_by_project(
                    session, revision.project_id
                )
                lock_keys.extend(("character", item.id) for item in characters)
                world_info = await world_info_repo.get_by_project_id(
                    session, revision.project_id
                )
                if world_info is not None:
                    entries = await world_info_entry_repo.list_all_by_world_info(
                        session, world_info.id
                    )
                    lock_keys.extend(("world_entry", item.id) for item in entries)
                for entity_type, entity_id in sorted(set(lock_keys)):
                    await stack.enter_async_context(
                        document_lock(entity_type, entity_id)
                    )
        yield


def _snapshot_order(snapshot: Any) -> int | None:
    if hasattr(snapshot, "chapter_order"):
        return snapshot.chapter_order
    return getattr(snapshot, "order", None)


def _snapshot_volume_id(snapshot: Any) -> str | None:
    return getattr(snapshot, "volume_id", None)


def _chapter_matches_snapshot(snapshot: Any, current: Any | None) -> bool:
    if not snapshot.exists:
        return current is None
    if current is None:
        return False
    snapshot_order = _snapshot_order(snapshot)
    snapshot_volume_id = _snapshot_volume_id(snapshot)
    if current.content != (snapshot.content or ""):
        return False
    if current.title != snapshot.title:
        return False
    if snapshot_order is not None and current.order != snapshot_order:
        return False
    if snapshot_volume_id is not None and current.volume_id != snapshot_volume_id:
        return False
    return True


def _chapter_has_interleaved_edits(
    snapshot: Any,
    commits: list[Any],
    current: Any | None,
) -> bool:
    """Return True when non-Agent edits happened on this chapter during/after the
    Agent revisions, or when commit history cannot prove the chapter is untouched."""
    if not commits:
        return not _chapter_matches_snapshot(snapshot, current)

    first = commits[0]
    snapshot_order = _snapshot_order(snapshot)
    snapshot_volume_id = _snapshot_volume_id(snapshot)
    if snapshot.exists:
        if (
            first.snapshot_content != (snapshot.content or "")
            or first.snapshot_title != snapshot.title
            or (snapshot_order is not None and first.snapshot_order != snapshot_order)
        ):
            return True
    else:
        if (
            first.operation != "create"
            or first.snapshot_content is not None
            or first.snapshot_title is not None
            or first.snapshot_order is not None
        ):
            return True

    for previous, following in zip(commits, commits[1:]):
        if (
            following.snapshot_content != previous.new_content
            or following.snapshot_title != previous.new_title
            or following.snapshot_order != previous.new_order
        ):
            return True

    last = commits[-1]
    if last.operation == "delete" or last.new_content is None:
        return current is not None

    if current is None:
        return True

    if (
        current.content != last.new_content
        or current.title != last.new_title
        or current.order != last.new_order
    ):
        return True

    if (
        snapshot.exists
        and snapshot_volume_id is not None
        and current.volume_id != snapshot_volume_id
    ):
        return True

    return False


def _chapter_has_interleaved_metadata_edits(
    snapshot: Any,
    commits: list[Any],
    current: Any,
) -> bool:
    """Return True when chapter metadata (title/order/volume) changed outside Agent commits."""
    snapshot_order = _snapshot_order(snapshot)
    snapshot_volume_id = _snapshot_volume_id(snapshot)
    if (
        snapshot_volume_id is not None
        and current.volume_id != snapshot_volume_id
    ):
        return True
    if not commits:
        return current.title != snapshot.title or (
            snapshot_order is not None and current.order != snapshot_order
        )
    first = commits[0]
    if first.snapshot_title != snapshot.title or (
        snapshot_order is not None and first.snapshot_order != snapshot_order
    ):
        return True
    for previous, following in zip(commits, commits[1:]):
        if (
            following.snapshot_title != previous.new_title
            or following.snapshot_order != previous.new_order
        ):
            return True
    last = commits[-1]
    return current.title != last.new_title or current.order != last.new_order


async def _commits_by_chapter(
    session: AsyncSession, revisions: list
) -> dict[str, list[Any]]:
    from app.storage.repos import commit_repo

    changes: dict[str, list[Any]] = {}
    for revision in revisions:
        for commit in await commit_repo.list_by_revision(session, revision.id):
            changes.setdefault(commit.chapter_id, []).append(commit)
    return changes


async def inspect_rollback_interleaving(
    session: AsyncSession, snapshots: dict, revisions: list
) -> list[str]:
    """Return chapter IDs that have interleaved/subsequent non-Agent edits."""
    if not snapshots or not await is_enabled(session):
        return []
    changes = await _commits_by_chapter(session, revisions)
    interleaved: list[str] = []
    for chapter_id, snapshot in snapshots.items():
        current = await chapter_repo.get_by_id(session, chapter_id)
        commits = changes.get(chapter_id, [])
        if _chapter_has_interleaved_edits(snapshot, commits, current):
            interleaved.append(chapter_id)
    return interleaved


async def prepare_rollback(
    session: AsyncSession, snapshots: dict, revisions: list, *, mode: str = "separate"
) -> dict:
    if not snapshots or not await is_enabled(session):
        return {}
    await hub.start()
    changes = await _commits_by_chapter(session, revisions)
    results = {}
    for chapter_id, snapshot in snapshots.items():
        current = await chapter_repo.get_by_id(session, chapter_id)
        commits = changes.get(chapter_id, [])
        interleaved = (
            _chapter_has_interleaved_edits(snapshot, commits, current)
            if mode == "separate"
            else False
        )
        if current is None or not snapshot.exists:
            if mode == "full" or not interleaved:
                if current is not None:
                    record = await session.get(ChapterCollaboration, chapter_id)
                    if record is not None:
                        session.info.setdefault("collaboration_evictions", []).append(
                            room_for(record)
                        )
                continue
            raise ConflictError(
                "章节创建或删除无法分离回滚，请选择完整回滚"
            )
        desired = snapshot.content or ""
        if mode == "separate" and not interleaved and current.content == desired:
            continue
        record = await document_record(session, chapter_id)
        saved = await load_document(session, room_for(record))
        if mode == "full":
            results[chapter_id] = hub.prepare(room_for(record), saved, content=desired)
            continue
        if not commits:
            raise ConflictError("缺少安全回滚所需的 Agent 修改记录，请选择完整回滚")
        if interleaved and _chapter_has_interleaved_metadata_edits(
            snapshot, commits, current
        ):
            raise ConflictError("章节属性已改变，无法安全分离回滚，请选择完整回滚")
        # Merge nearby character changes into meaningful text ranges. Tiny
        # one-character inverse patches are often ambiguous in fiction prose.
        edits = []
        for commit in reversed(commits):
            baseline, previous_content = commit.new_content, commit.snapshot_content
            if baseline is None or previous_content is None:
                raise ConflictError("缺少安全回滚所需的 Agent 修改记录，请选择完整回滚")
            ranges = []
            for tag, i, j, a, b in SequenceMatcher(None, baseline, previous_content).get_opcodes():
                if tag == "equal":
                    continue
                if ranges and i - ranges[-1][1] < 48:
                    previous = ranges[-1]
                    ranges[-1] = (previous[0], j, previous[2], b)
                else:
                    ranges.append((i, j, a, b))
            for i, j, a, b in reversed(ranges):
                old = baseline[i:j]
                edits.append(
                    {
                        "old": old,
                        "text": previous_content[a:b],
                        "left": baseline[max(0, i - 48) : i],
                        "right": baseline[j : j + 48],
                        "unique": bool(old) and baseline.count(old) == 1,
                    }
                )
        try:
            result = hub.prepare(room_for(record), saved, edits=edits)
        except ConflictError:
            if interleaved:
                raise
            result = hub.prepare(room_for(record), saved, content=desired)
        results[chapter_id] = result
    # All chapter patches have been validated before changing the transaction.
    for result in results.values():
        await persist_document(session, result, record_activity=False)
        session.info.setdefault("collaboration_updates", []).append(result)
    return results


async def prepare_markdown_rollback(
    session: AsyncSession,
    *,
    notes: dict,
    world_entries: dict,
    characters: dict,
) -> None:
    if (not notes and not world_entries and not characters) or not await is_enabled(
        session
    ):
        return
    await hub.start()
    prepared: list[dict] = []
    groups = (
        ("note", notes),
        ("world_entry", world_entries),
        ("character", characters),
    )
    for entity_type, snapshots in groups:
        for entity_id, snapshot in snapshots.items():
            current_content = await _get_markdown_entity_content(
                session, entity_type, entity_id
            )
            if current_content is None or not snapshot.exists:
                if current_content is not None:
                    record = await session.get(
                        DocumentCollaboration, (entity_type, entity_id)
                    )
                    if record is not None:
                        session.info.setdefault("collaboration_evictions", []).append(
                            markdown_room_for(record)
                        )
                continue
            desired = (
                (snapshot.description or "")
                if entity_type == "character"
                else (snapshot.content or "")
            )
            if current_content == desired:
                continue
            record = await markdown_document_record(session, entity_type, entity_id)
            room = markdown_room_for(record)
            saved = await load_markdown_document(session, room)
            prepared.append(hub.prepare(room, saved, content=desired))
    for result in prepared:
        await persist_markdown_document(session, result)
        session.info.setdefault("collaboration_updates", []).append(result)
