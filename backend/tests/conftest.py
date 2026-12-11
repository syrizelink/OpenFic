# -*- coding: utf-8 -*-
"""
测试配置。

使用 module-scoped 引擎避免每个测试重建引擎和全部表，
通过每测试连接级事务回滚实现隔离。
"""

from collections.abc import AsyncGenerator
import os
from pathlib import Path
import sqlite3
import shutil

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import StaticPool
from sqlmodel import SQLModel

from app.api.exceptions import register_exception_handlers
from app.api.routers import (
    audio,
    agent_rules,
    quick_prompts,
    agent_definitions,
    agent_runtime,
    background,
    characters,
    chapter_context,
    chapter_exports,
    chapters,
    openai_codex,
    commands,
    dashboard,
    health,
    import_router,
    model_icons,
    model_provider_catalog,
    model_providers,
    models,
    notes,
    projects,
    prompt_chains,
    retrieval_index,
    runtime_config,
    skills,
    skill_reference_docs,
    settings,
    tasks,
    volumes,
    world_info,
    world_info_entries,
)
from app.models.catalog import CatalogIconProxyService
from app.storage.database import _set_postgresql_timezone, _set_sqlite_pragma, get_session
from tests.model_registry import register_sqlmodel_models


TEST_DATABASE_URL = os.getenv(
    "OPENFIC_TEST_DATABASE_URL",
    "sqlite+aiosqlite:///:memory:",
)

_per_test_session: AsyncSession | None = None


@pytest.fixture
def fast_checkpoint_sqlite(monkeypatch: pytest.MonkeyPatch) -> None:
    """Avoid host-dependent fsync latency in checkpoint behavior tests."""
    original_connect = sqlite3.connect

    def connect(*args, **kwargs):
        connection = original_connect(*args, **kwargs)
        connection.execute("PRAGMA synchronous = OFF")
        return connection

    monkeypatch.setattr(sqlite3, "connect", connect)
    monkeypatch.setattr(sqlite3.dbapi2, "connect", connect)


class _NotFoundIconHttpClient:
    """Avoid network-client setup for tests that do not exercise icon fetching."""

    async def get(self, url: str) -> httpx.Response:
        return httpx.Response(404, request=httpx.Request("GET", url))

    async def aclose(self) -> None:
        pass


def _create_test_app() -> FastAPI:
    test_app = FastAPI()
    test_app.state.catalog_icon_proxy_service = CatalogIconProxyService(
        client=_NotFoundIconHttpClient()
    )
    test_app.include_router(model_icons.router)
    test_app.include_router(health.router, prefix="/api/v1")
    test_app.include_router(projects.router, prefix="/api/v1")
    test_app.include_router(volumes.router, prefix="/api/v1")
    test_app.include_router(chapters.router, prefix="/api/v1")
    test_app.include_router(notes.router, prefix="/api/v1")
    test_app.include_router(commands.router, prefix="/api/v1")
    test_app.include_router(characters.router, prefix="/api/v1")
    test_app.include_router(world_info.router, prefix="/api/v1")
    test_app.include_router(world_info_entries.router, prefix="/api/v1")
    test_app.include_router(settings.router, prefix="/api/v1")
    test_app.include_router(audio.router, prefix="/api/v1")
    test_app.include_router(import_router.router, prefix="/api/v1")
    test_app.include_router(model_providers.router, prefix="/api/v1")
    test_app.include_router(openai_codex.router, prefix="/api/v1")
    test_app.include_router(model_provider_catalog.router, prefix="/api/v1")
    test_app.include_router(models.router, prefix="/api/v1")
    test_app.include_router(prompt_chains.router, prefix="/api/v1")
    test_app.include_router(agent_definitions.router, prefix="/api/v1")
    test_app.include_router(agent_rules.router, prefix="/api/v1")
    test_app.include_router(quick_prompts.router, prefix="/api/v1")
    test_app.include_router(retrieval_index.router, prefix="/api/v1")
    test_app.include_router(retrieval_index.global_router, prefix="/api/v1")
    test_app.include_router(runtime_config.router, prefix="/api/v1")
    test_app.include_router(skills.router, prefix="/api/v1")
    test_app.include_router(skill_reference_docs.router, prefix="/api/v1")
    test_app.include_router(chapter_context.router, prefix="/api/v1")
    test_app.include_router(chapter_exports.router, prefix="/api/v1")
    test_app.include_router(tasks.router, prefix="/api/v1")
    test_app.include_router(agent_runtime.router, prefix="/api/v1/agent")
    test_app.include_router(background.router, prefix="/api/v1")
    test_app.include_router(dashboard.router, prefix="/api/v1")
    register_exception_handlers(test_app)
    return test_app


async def _override_get_session() -> AsyncGenerator[AsyncSession, None]:
    if _per_test_session is None:
        raise RuntimeError("No active test session")
    yield _per_test_session


@pytest.fixture(scope="session", autouse=True)
def _disable_error_telemetry():
    """禁用错误遥测，避免测试触发真实 PostHog 网络请求。"""
    import app.telemetry as telemetry
    from app.settings import settings as app_settings

    app_settings.posthog_api_key = ""
    telemetry.set_telemetry_enabled(False)
    yield


@pytest_asyncio.fixture(scope="module")
async def db_engine():
    """Module-scoped 引擎：同一模块的测试共享引擎和表结构。"""
    register_sqlmodel_models()
    engine_options: dict[str, object] = {"echo": False}
    if engine_url_is_sqlite := TEST_DATABASE_URL.startswith("sqlite"):
        engine_options["poolclass"] = StaticPool
    engine = create_async_engine(TEST_DATABASE_URL, **engine_options)
    if engine_url_is_sqlite:
        event.listen(engine.sync_engine, "connect", _set_sqlite_pragma)
    else:
        event.listen(engine.sync_engine, "connect", _set_postgresql_timezone)
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
        conn.info["test_schema_ready"] = True
    yield engine
    await engine.dispose()


@pytest_asyncio.fixture(autouse=True)
async def isolate_collaboration_hub() -> AsyncGenerator[None, None]:
    """Reset in-process collaboration hub state between tests."""
    from app.collaboration.service import hub

    yield
    if hub.started or hub.paused or hub.rooms:
        await hub.stop()
        hub.paused = False


@pytest_asyncio.fixture(autouse=True)
async def isolate_postgresql_checkpointer() -> AsyncGenerator[None, None]:
    """Prevent the async PG saver from crossing pytest event loops."""
    from app.settings import settings as app_settings

    if app_settings.database_backend != "postgresql":
        yield
        return

    from app.agent_runtime.runner.checkpointer import reset_checkpointer

    await reset_checkpointer()
    try:
        yield
    finally:
        await reset_checkpointer()


@pytest_asyncio.fixture(scope="module")
async def _test_app():
    """Module-scoped FastAPI 测试应用。"""
    test_app = _create_test_app()
    test_app.dependency_overrides[get_session] = _override_get_session
    return test_app


@pytest_asyncio.fixture
async def client(_test_app: FastAPI, db_engine) -> AsyncGenerator[AsyncClient, None]:
    """每个测试的 HTTP 客户端。通过连接级事务实现隔离。"""
    global _per_test_session
    async with db_engine.begin() as setup_conn:
        # Cancelled SQLite IO can replace the connection and lose its in-memory schema.
        if not setup_conn.info.get("test_schema_ready"):
            await setup_conn.run_sync(SQLModel.metadata.create_all)
            setup_conn.info["test_schema_ready"] = True

    async with db_engine.connect() as conn:
        await conn.begin()
        session = AsyncSession(
            bind=conn,
            expire_on_commit=False,
            autoflush=False,
        )
        _per_test_session = session

        async with AsyncClient(
            transport=ASGITransport(app=_test_app),
            base_url="http://test",
        ) as http_client:
            yield http_client

        await conn.rollback()
        await session.close()
        _per_test_session = None


@pytest_asyncio.fixture
async def isolated_prompts_dir(
    monkeypatch, tmp_path: Path
) -> AsyncGenerator[Path, None]:
    """每个测试使用隔离的 prompts 目录，避免污染仓库内 YAML。"""
    import app.prompts.loader as prompt_loader

    source_dir = prompt_loader.PROMPTS_DIR
    prompts_dir = tmp_path / "prompts"
    shutil.copytree(source_dir, prompts_dir)
    monkeypatch.setattr(prompt_loader, "PROMPTS_DIR", prompts_dir)

    try:
        yield prompts_dir
    finally:
        shutil.rmtree(prompts_dir, ignore_errors=True)


def pytest_sessionfinish(session, exitstatus):
    """关闭全局 checkpoint 连接，避免 aiosqlite 非守护线程阻止进程退出。"""
    import asyncio

    from app.agent_runtime.runner import checkpointer

    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(checkpointer.close_checkpointer())
    finally:
        loop.close()


@pytest_asyncio.fixture
async def session(client: AsyncClient) -> AsyncGenerator[AsyncSession, None]:
    """向后兼容：从 app 覆盖中获取与 client 相同的数据库会话。"""
    app = client._transport.app  # type: ignore
    session_generator = app.dependency_overrides[get_session]
    async for sess in session_generator():
        yield sess
