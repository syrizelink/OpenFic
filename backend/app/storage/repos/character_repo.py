# -*- coding: utf-8 -*-
"""Character Repository - 角色数据访问层。"""

from datetime import UTC, datetime
from typing import Any, cast

from sqlalchemy import delete as sql_delete
from sqlalchemy.engine import CursorResult
from sqlalchemy import func, inspect, or_, select
from sqlalchemy import update as sql_update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from app.storage.models.character import Character


async def create(session: AsyncSession, character: Character) -> Character:
    """创建角色。"""
    session.add(character)
    await session.flush()
    await session.refresh(character)
    return character


async def get_by_id(session: AsyncSession, character_id: str) -> Character | None:
    """按 ID 获取角色。"""
    result = await session.execute(
        select(Character).where(col(Character.id) == character_id)
    )
    return result.scalar_one_or_none()


async def list_names_by_project(session: AsyncSession, project_id: str) -> list[str]:
    """获取项目下所有角色名称。"""
    result = await session.execute(
        select(col(Character.name)).where(col(Character.project_id) == project_id)
    )
    return list(result.scalars().all())


async def name_exists(
    session: AsyncSession,
    project_id: str,
    name: str,
    exclude_character_id: str | None = None,
) -> bool:
    """检查同项目下角色名称是否存在。"""
    statement = select(col(Character.id)).where(
        col(Character.project_id) == project_id,
        col(Character.name) == name,
    )
    if exclude_character_id is not None:
        statement = statement.where(col(Character.id) != exclude_character_id)
    result = await session.execute(statement.limit(1))
    return result.scalar_one_or_none() is not None


async def list_by_project(
    session: AsyncSession,
    project_id: str,
    page: int = 1,
    page_size: int = 50,
) -> tuple[list[Character], int]:
    """按项目获取角色列表。"""
    count_result = await session.execute(
        select(func.count(col(Character.id))).where(col(Character.project_id) == project_id)
    )
    total = count_result.scalar_one()

    offset = (page - 1) * page_size
    result = await session.execute(
        select(Character)
        .where(col(Character.project_id) == project_id)
        .order_by(col(Character.is_favorited).desc(), col(Character.updated_at).desc())
        .offset(offset)
        .limit(page_size)
    )
    return list(result.scalars().all()), total


async def list_all_by_project(session: AsyncSession, project_id: str, query: str = "") -> list[Character]:
    """按项目获取全部角色列表。"""
    result = await session.execute(
        select(Character)
        .where(col(Character.project_id) == project_id)
        .where(col(Character.name).icontains(query, autoescape=True))
        .order_by(col(Character.is_favorited).desc(), col(Character.updated_at).desc())
    )
    return list(result.scalars().all())


async def update(session: AsyncSession, character: Character) -> Character:
    """更新角色。"""
    state = inspect(character)
    if state is not None and state.attrs.description.history.has_changes():
        from app.collaboration.service import guard_legacy_markdown_write

        await guard_legacy_markdown_write(session, "character", character.id)
    session.add(character)
    await session.flush()
    await session.refresh(character)
    return character


async def search_by_project(session: AsyncSession, project_id: str, query: str) -> list[Character]:
    """按项目搜索角色名称和描述。"""
    pattern = f"%{query}%"
    result = await session.execute(
        select(Character)
        .where(col(Character.project_id) == project_id)
        .where(or_(col(Character.name).ilike(pattern), col(Character.description).ilike(pattern)))
        .order_by(col(Character.is_favorited).desc(), col(Character.updated_at).desc())
    )
    return list(result.scalars().all())


async def list_by_project_and_ids(
    session: AsyncSession,
    project_id: str,
    character_ids: list[str],
) -> list[Character]:
    """按项目和 ID 列表获取角色。"""
    if not character_ids:
        return []
    result = await session.execute(
        select(Character).where(
            col(Character.project_id) == project_id,
            col(Character.id).in_(character_ids),
        )
    )
    return list(result.scalars().all())


async def batch_update_favorite(
    session: AsyncSession,
    project_id: str,
    character_ids: list[str],
    is_favorited: bool,
) -> int:
    """批量更新角色收藏状态。"""
    if not character_ids:
        return 0
    result = await session.execute(
        sql_update(Character)
        .where(
            col(Character.project_id) == project_id,
            col(Character.id).in_(character_ids),
        )
        .values(is_favorited=is_favorited, updated_at=datetime.now(UTC))
    )
    await session.flush()
    return cast("CursorResult[Any]", result).rowcount


async def batch_delete(
    session: AsyncSession,
    project_id: str,
    character_ids: list[str],
) -> int:
    """批量删除角色。"""
    if not character_ids:
        return 0
    from app.collaboration.service import cleanup_markdown_documents

    matching_ids = list(
        (
            await session.execute(
                select(col(Character.id)).where(
                    col(Character.project_id) == project_id,
                    col(Character.id).in_(character_ids),
                )
            )
        )
        .scalars()
        .all()
    )
    await cleanup_markdown_documents(session, "character", matching_ids)
    result = await session.execute(
        sql_delete(Character).where(
            col(Character.project_id) == project_id,
            col(Character.id).in_(character_ids),
        )
    )
    await session.flush()
    return cast("CursorResult[Any]", result).rowcount


async def delete(session: AsyncSession, character: Character) -> None:
    """删除角色。"""
    from app.collaboration.service import cleanup_markdown_documents

    await cleanup_markdown_documents(session, "character", [character.id])
    await session.delete(character)
    await session.flush()
