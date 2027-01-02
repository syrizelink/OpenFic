"""WebRouter provider（可选依赖，无需 API Key）。"""

from __future__ import annotations

from app.agent_runtime.tools.errors import ToolExecutionError
from app.agent_runtime.tools.impls.web_search.providers.base import (
    WebSearchProvider,
    WebSearchProviderConfig,
    WebSearchResponse,
    WebSearchResult,
)

WEBROUTER_SNIPPET_MAX_CHARS = 300
WEBROUTER_TIMEOUT_SECONDS = 30.0
WEBROUTER_MISSING_MESSAGE = (
    "WebRouter 未安装：请在 backend 目录执行 `uv sync --extra webrouter` 安装可选依赖"
)


def _snippet(text: str) -> str:
    return " ".join(text.split())[:WEBROUTER_SNIPPET_MAX_CHARS]


class WebRouterProvider(WebSearchProvider):
    name = "webrouter"

    async def search(
        self,
        query: str,
        config: WebSearchProviderConfig,
    ) -> WebSearchResponse:
        # 可选依赖：只有选择该 provider 时才导入
        try:
            from web_router import AsyncWebRouter
        except ImportError as exc:
            raise ToolExecutionError(WEBROUTER_MISSING_MESSAGE) from exc

        # use_environment=False：不读取进程环境变量中的其它服务商 Key，只走免 Key 后端
        try:
            async with AsyncWebRouter(use_environment=False) as router:
                response = await router.search(
                    query,
                    max_results=config.max_results,
                    timeout=WEBROUTER_TIMEOUT_SECONDS,
                )
        except Exception as exc:
            raise ToolExecutionError(f"WebRouter 搜索失败: {exc}") from exc

        results = [
            WebSearchResult(
                title=item.title or "",
                url=item.url or "",
                snippet=_snippet(item.description or item.content or ""),
            )
            for item in response.results
        ]
        return WebSearchResponse(answer=response.answer or None, results=results)
