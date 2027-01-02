"""检索 OpenFic 官方文档的 Agent 工具。"""

from __future__ import annotations

from textwrap import dedent

from pydantic import BaseModel, Field

from app.agent_runtime.tools.base import AgentTool
from app.agent_runtime.tools.impls.docs.service import (
    DEFAULT_SEARCH_MAX_RESULTS,
    MAX_SEARCH_MAX_RESULTS,
    DocSearchResult,
    load_docs_trust_env,
    search_docs,
)
from app.agent_runtime.tools.registry import ToolRegistry


class SearchOpenFicDocsInput(BaseModel):
    query: str = Field(
        min_length=1,
        max_length=200,
        description="检索关键词或自然语言问题，例如：技能怎么挂载、迁移 PostgreSQL、插件声明式 UI",
    )
    max_results: int = Field(
        default=DEFAULT_SEARCH_MAX_RESULTS,
        ge=1,
        le=MAX_SEARCH_MAX_RESULTS,
        description="最多返回的相关片段条数",
    )


class SearchOpenFicDocsOutput(BaseModel):
    query: str
    results: list[DocSearchResult]


@ToolRegistry.register
class SearchOpenFicDocsTool(AgentTool):
    name: str = "search_openfic_docs"
    description: str = dedent("""\
        检索 OpenFic 官方文档，返回按相关性排序的章节片段、文档路径（path）和来源链接。
        当用户对 OpenFic 的安装、部署、数据库迁移、模型或提供商配置、功能使用（如 Agent、技能等）或插件开发/SDK 有疑问时，优先使用此工具查证，避免凭猜测回答。
        不要用于检索小说章节、角色、世界书或笔记内容。
        如果返回的片段不足以完整回答，再调用 read_openfic_doc 传入对应的 path 读取整页文档。
    """)
    access_level: str = "readonly"
    args_schema: type[BaseModel] = SearchOpenFicDocsInput

    async def _execute(
        self,
        query: str,
        max_results: int = DEFAULT_SEARCH_MAX_RESULTS,
    ) -> str:
        trust_env = await load_docs_trust_env()
        results = await search_docs(
            query,
            max_results=max_results,
            trust_env=trust_env,
        )
        return SearchOpenFicDocsOutput(
            query=query.strip(),
            results=results,
        ).model_dump_json()
