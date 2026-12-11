import json

from pydantic import BaseModel, Field

from app.agent_runtime.tools.base import AgentTool
from app.agent_runtime.tools.errors import ToolExecutionError
from app.agent_runtime.tools.impls._locks import keyed_lock
from app.agent_runtime.tools.impls.chapter.refs import VolumeRef, resolve_volume_from_list
from app.agent_runtime.tools.registry import ToolRegistry
from app.storage.database import create_session
from app.storage.repos import chapter_repo, volume_repo
from app.storage.services import volume_service
from app.storage.services.version_control_service import refresh_project_stats


class DeleteVolumeInput(BaseModel):
    volume_ref: VolumeRef = Field(description="目标卷")
    cascade: bool = Field(
        default=False,
        description="是否连同卷内全部章节一起删除；删除非空卷时必须指定为true",
    )


@ToolRegistry.register
class DeleteVolumeTool(AgentTool):
    name: str = "delete_volume"
    description: str = "删除指定卷"
    access_level: str = "write"
    args_schema: type[BaseModel] = DeleteVolumeInput

    async def _execute(self, volume_ref: dict, cascade: bool = False) -> str:
        session = await create_session()
        try:
            volume = resolve_volume_from_list(
                await volume_repo.list_by_project(session, self.project_id),
                VolumeRef.model_validate(volume_ref),
            )
            volume_id = volume.id
            await session.rollback()
            async with await keyed_lock(("volumes", self.project_id)):
                if await volume_repo.get_by_id(session, volume_id) is None:
                    raise ToolExecutionError(f"卷不存在: {volume_id}")
                chapter_count = await chapter_repo.count_by_volume(session, volume_id)
                if chapter_count > 0 and not cascade:
                    await session.rollback()
                    return json.dumps(
                        {"error": "卷非空，删除时需要 cascade=true"},
                        ensure_ascii=False,
                    )

                await volume_service.delete_volume(session, volume_id, cascade=cascade)
                await refresh_project_stats(session, self.project_id)
                await session.commit()
                if isinstance(session.info, dict) and session.info.get("collaboration_evictions"):
                    from app.collaboration.service import publish_committed_updates

                    await publish_committed_updates(session)
                return json.dumps(
                    {
                        "success": True,
                    },
                    ensure_ascii=False,
                )
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()
