"""读取 OpenFic 官方文档指定页面的 Agent 工具。"""

from __future__ import annotations

from textwrap import dedent

from pydantic import BaseModel, Field

from app.agent_runtime.tools.base import AgentTool
from app.agent_runtime.tools.errors import ToolExecutionError
from app.agent_runtime.tools.impls.docs.service import (
    DEFAULT_READ_DOC_MAX_CHARS,
    MAX_READ_DOC_MAX_CHARS,
    fetch_doc_page,
    load_docs_trust_env,
)
from app.agent_runtime.tools.registry import ToolRegistry


class ReadOpenFicDocInput(BaseModel):
    path: str = Field(
        min_length=1,
        description="OpenFic 官方文档路径（来自 search_openfic_docs 返回的 path，如 feature/skill、postgre-sql、plugin-sdk/ui/declarative-ui）或文档站页面 URL",
    )
    start_index: int = Field(
        default=0,
        ge=0,
        le=1_000_000,
        description="正文分段读取的起始字符位置",
    )
    max_chars: int = Field(
        default=DEFAULT_READ_DOC_MAX_CHARS,
        ge=1,
        le=MAX_READ_DOC_MAX_CHARS,
        description="本次最多返回的正文字符数",
    )


class ReadOpenFicDocOutput(BaseModel):
    path: str
    url: str
    title: str
    content: str
    content_length: int
    start_index: int
    next_start_index: int | None
    truncated: bool


@ToolRegistry.register
class ReadOpenFicDocTool(AgentTool):
    name: str = "read_openfic_doc"
    description: str = dedent("""\
        读取 OpenFic 官方文档指定页面的完整 Markdown 内容。
        仅用于用户询问 OpenFic 使用、配置、部署或插件开发问题时查阅官方文档；不要用于读取小说章节、笔记、附件或任意外部网页。
        通常应先用 search_openfic_docs 获取 path，当片段不够完整、需要查看完整步骤/参数表/示例代码时再调用本工具。
    """)
    access_level: str = "readonly"
    args_schema: type[BaseModel] = ReadOpenFicDocInput

    async def _execute(
        self,
        path: str,
        start_index: int = 0,
        max_chars: int = DEFAULT_READ_DOC_MAX_CHARS,
    ) -> str:
        trust_env = await load_docs_trust_env()
        page = await fetch_doc_page(path, trust_env=trust_env)
        content_length = len(page.markdown)
        if start_index > content_length:
            raise ToolExecutionError(
                "正文起始位置超过文档长度",
                code="validation_error",
            )

        end_index = min(start_index + max_chars, content_length)
        content = page.markdown[start_index:end_index]
        next_start_index = end_index if end_index < content_length else None

        return ReadOpenFicDocOutput(
            path=page.path,
            url=page.url,
            title=page.title,
            content=content,
            content_length=content_length,
            start_index=start_index,
            next_start_index=next_start_index,
            truncated=next_start_index is not None,
        ).model_dump_json()
