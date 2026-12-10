"""Authenticated Yjs WebSockets served by the existing FastAPI application."""

import base64
from contextlib import suppress
from typing import Annotated

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from loguru import logger
from pycrdt import create_awareness_message, create_sync_message
from sqlalchemy.ext.asyncio import AsyncSession

from app.collaboration.document import new_document, text_of
from app.collaboration.service import (
    Client,
    chapter_lock,
    control_message,
    document_record,
    hub,
    is_enabled,
    load_document,
    persist_document,
    room_for,
)
from app.core.errors import ConflictError
from app.storage.database import create_session, get_session

router = APIRouter(prefix="/collaboration", tags=["collaboration"])


@router.post("/chapters/{chapter_id}/session")
async def create_collaboration_session(
    chapter_id: str, session: Annotated[AsyncSession, Depends(get_session)]
) -> dict:
    if not await is_enabled(session):
        raise ConflictError("实验性协同编辑未开启")
    await hub.start()
    async with chapter_lock(chapter_id):
        record = await document_record(session, chapter_id)
        name = room_for(record)
        # Persist seed identities once, before clients can receive any content,
        # without leaving an unused 0-client room resident in memory.
        if record.state is None:
            saved = await load_document(session, name)
            if name in hub.rooms:
                data = hub.snapshot(name)
            else:
                seed_document = new_document(saved["content"])
                data = {
                    "room": name,
                    "state": base64.b64encode(seed_document.get_update()).decode(),
                    "content": text_of(seed_document),
                    "version": saved["version"],
                }
            await persist_document(session, data, record_activity=False)
        await session.commit()
    return {"room": name}


@router.websocket("/chapters/{chapter_id}/{epoch}")
async def chapter_socket(websocket: WebSocket, chapter_id: str, epoch: str) -> None:
    name = f"{chapter_id}:{epoch}"
    session = await create_session()
    room = None
    client: Client | None = None
    initial_sync: bytes | None = None
    initial_awareness: bytes | None = None
    try:
        async with chapter_lock(chapter_id):
            if not await is_enabled(session) or hub.paused:
                await websocket.close(code=1008)
                return
            saved = await load_document(session, name)
            await hub.start()
            room = hub.get_room(name, saved)
            await websocket.accept()
            client = Client(websocket)
            room.clients.add(client)
            initial_sync = create_sync_message(room.document)
            if room.awareness.states:
                initial_awareness = create_awareness_message(
                    room.awareness.encode_awareness_update(list(room.awareness.states))
                )
    except (ConflictError, ValueError):
        await websocket.close(code=1008)
        return
    except WebSocketDisconnect:
        return
    finally:
        await session.close()

    assert room is not None and client is not None and initial_sync is not None
    try:
        await client.send(initial_sync)
        if initial_awareness is not None:
            await client.send(initial_awareness)
        while True:
            await hub.handle_message(name, client, await websocket.receive_bytes())
    except WebSocketDisconnect:
        pass
    except ValueError as exc:
        logger.warning("Collaboration document rejected: {}", exc)
        with suppress(RuntimeError, OSError, WebSocketDisconnect):
            await client.send(
                control_message(
                    {"type": "error", "code": "invalid_document", "message": str(exc)}
                )
            )
            await websocket.close(code=1011)
    except ConflictError as exc:
        logger.warning("Collaboration document unavailable: {}", exc)
        with suppress(RuntimeError, OSError, WebSocketDisconnect):
            await client.send(
                control_message(
                    {
                        "type": "error",
                        "code": "document_unavailable",
                        "message": str(exc),
                    }
                )
            )
            await websocket.close(code=1008)
    except Exception as exc:
        logger.warning("Collaboration connection failed transiently: {}", exc)
        with suppress(RuntimeError, OSError, WebSocketDisconnect):
            await websocket.close(code=1012)
    finally:
        removal_message: bytes | None = None
        async with chapter_lock(chapter_id):
            room.clients.discard(client)
            if client.awareness_ids:
                room.awareness.remove_awareness_states(list(client.awareness_ids), client)
                if room.clients:
                    removal_message = create_awareness_message(
                        room.awareness.encode_awareness_update(list(client.awareness_ids))
                    )
            if not room.clients and hub.rooms.get(name) is room:
                hub.rooms.pop(name, None)
        if removal_message is not None:
            await hub.broadcast(room, removal_message)
