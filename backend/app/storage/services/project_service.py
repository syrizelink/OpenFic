# -*- coding: utf-8 -*-
"""
Project Service - 项目业务逻辑层。
"""

from dataclasses import dataclass
from datetime import UTC, datetime

from fastapi import UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import NotFoundError
from app.core.storage import delete_cover_file, save_cover_file
from app.storage.models.project import Project
from app.storage.repos import chapter_repo, character_relationship_repo, project_repo, volume_repo
from app.storage.services import task_service, volume_service
from app.storage.services.revision_service import delete_revision_data_by_project


@dataclass
class ProjectListResult:
    """项目列表结果。"""

    items: list[Project]
    total: int
    page: int
    page_size: int


async def create_project(
    session: AsyncSession,
    title: str,
    description: str | None = None,
    cover_file: UploadFile | None = None,
) -> Project:
    """
    创建项目。

    Args:
        session: 数据库 session。
        title: 项目标题。
        description: 项目简介，可选。
        cover_file: 封面文件，可选。

    Returns:
        创建的项目实例。
    """
    project = Project(title=title, description=description)
    project = await project_repo.create(session, project)
    await volume_service.create_default_volume(session, project.id)

    # 如果提供了封面文件，保存封面
    if cover_file:
        cover_path = await save_cover_file(project.id, cover_file)
        project.cover_path = cover_path
        project = await project_repo.update(session, project)

    return project


async def get_project(session: AsyncSession, project_id: str) -> Project:
    """
    获取项目。

    Args:
        session: 数据库 session。
        project_id: 项目 ID。

    Returns:
        项目实例。

    Raises:
        NotFoundError: 项目不存在。
    """
    project = await project_repo.get_by_id(session, project_id)
    if project is None:
        raise NotFoundError(f"项目不存在: {project_id}")
    return project


async def list_projects(
    session: AsyncSession,
    page: int = 1,
    page_size: int = 20,
    search: str | None = None,
    sort_by: str = "updated_at",
    sort_order: str = "desc",
) -> ProjectListResult:
    """
    获取项目列表。

    Args:
        session: 数据库 session。
        page: 页码，从 1 开始。
        page_size: 每页数量。
        search: 项目标题或简介搜索词。
        sort_by: 排序字段。
        sort_order: 排序方向。

    Returns:
        项目列表结果。
    """
    offset = (page - 1) * page_size
    items = await project_repo.list_all(
        session,
        offset=offset,
        limit=page_size,
        search=search,
        sort_by=sort_by,
        sort_order=sort_order,
    )
    total = await project_repo.count(session, search=search)
    return ProjectListResult(items=items, total=total, page=page, page_size=page_size)


async def update_project(
    session: AsyncSession,
    project_id: str,
    title: str | None = None,
    description: str | None = None,
    cover_file: UploadFile | None = None,
) -> Project:
    """
    更新项目。

    Args:
        session: 数据库 session。
        project_id: 项目 ID。
        title: 新标题，可选。
        description: 新简介，可选。
        cover_file: 新封面文件，可选。

    Returns:
        更新后的项目实例。

    Raises:
        NotFoundError: 项目不存在。
    """
    project = await get_project(session, project_id)

    if title is not None:
        project.title = title
    if description is not None:
        project.description = description

    # 如果提供了新封面，替换原有封面
    if cover_file:
        # 删除旧封面（如果存在）
        if project.cover_path:
            delete_cover_file(project.id)
        # 保存新封面
        cover_path = await save_cover_file(project.id, cover_file)
        project.cover_path = cover_path

    project.updated_at = datetime.now(UTC)
    return await project_repo.update(session, project)


async def delete_project(session: AsyncSession, project_id: str) -> None:
    """
    删除项目。

    Args:
        session: 数据库 session。
        project_id: 项目 ID。

    Raises:
        NotFoundError: 项目不存在。
    """
    project = await get_project(session, project_id)

    await character_relationship_repo.remove_for_project(session, project_id)

    await task_service.delete_all_tasks(session, project_id)
    await delete_revision_data_by_project(session, project_id)

    from app.collaboration.service import cleanup_markdown_documents
    from app.storage.repos import character_repo, note_repo, world_info_entry_repo, world_info_repo

    project_notes = await note_repo.list_by_project(
        session, project_id, include_hidden=True
    )
    await cleanup_markdown_documents(
        session, "note", [item.id for item in project_notes]
    )
    project_characters = await character_repo.list_all_by_project(session, project_id)
    await cleanup_markdown_documents(
        session, "character", [item.id for item in project_characters]
    )
    project_world_info = await world_info_repo.get_by_project_id(session, project_id)
    if project_world_info is not None:
        project_entries = await world_info_entry_repo.list_all_by_world_info(
            session, project_world_info.id
        )
        await cleanup_markdown_documents(
            session, "world_entry", [item.id for item in project_entries]
        )

    # 删除项目下的所有章节
    await chapter_repo.delete_by_project(session, project_id)
    await volume_repo.delete_by_project(session, project_id)

    # 删除封面文件（如果存在）
    if project.cover_path:
        delete_cover_file(project.id)

    await project_repo.delete(session, project)
