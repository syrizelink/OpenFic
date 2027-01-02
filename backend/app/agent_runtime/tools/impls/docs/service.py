"""OpenFic 官方文档检索与读取服务（基于 Mintlify 公开端点）。"""

from __future__ import annotations

from dataclasses import dataclass
import re
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx
from pydantic import BaseModel

from app.agent_runtime.tools.errors import ToolExecutionError
from app.agent_runtime.tools.impls.web_search.config import load_web_search_config
from app.storage.database import create_session

OPENFIC_DOCS_HOST = "openfic.syrizelink.top"
OPENFIC_DOCS_PREFIX = "/docs"
OPENFIC_DOCS_BASE_URL = f"https://{OPENFIC_DOCS_HOST}{OPENFIC_DOCS_PREFIX}"
OPENFIC_DOCS_SEARCH_URL = f"{OPENFIC_DOCS_BASE_URL}/.well-known/search"

DEFAULT_SEARCH_MAX_RESULTS = 5
MAX_SEARCH_MAX_RESULTS = 10
DEFAULT_READ_DOC_MAX_CHARS = 12_000
MAX_READ_DOC_MAX_CHARS = 32_000
DOCS_HTTP_TIMEOUT = httpx.Timeout(20.0, connect=10.0)
MAX_REDIRECTS = 3
DOCS_USER_AGENT = "OpenFic-DocsTool/1.0"

_RESULT_HEADER_PATTERN = re.compile(
    r"^##\s+(?P<title>.+?)\s*\n+"
    r"Source:\s*(?P<source>\S+)\s*\n+"
    r"Path:\s*(?P<path>\S+)"
    r"(?:\s*\n+Score:\s*(?P<score>[-+]?\d*\.?\d+))?"
    r"\s*\n+",
    re.MULTILINE,
)
_FRONTMATTER_PATTERN = re.compile(r"\A---\r?\n(.*?)\r?\n---\r?\n+", re.DOTALL)
_DOCS_INDEX_NOTE_PATTERN = re.compile(
    r"\A>\s*##\s*Documentation Index\r?\n(?:>.*\r?\n?)*\r?\n*",
    re.IGNORECASE,
)
_DOC_TITLE_PATTERN = re.compile(r"^#\s+(.+?)\s*$", re.MULTILINE)
_VALID_DOC_PATH_PATTERN = re.compile(r"^[A-Za-z0-9._/-]+$")


class DocSearchResult(BaseModel):
    title: str
    path: str
    source: str
    score: float | None = None
    content: str


@dataclass(frozen=True)
class FetchedDocPage:
    path: str
    url: str
    title: str
    markdown: str


async def load_docs_trust_env() -> bool:
    session = await create_session()
    try:
        config = await load_web_search_config(session)
        return config.trust_proxy_environment
    finally:
        await session.close()


def normalize_doc_path(value: str) -> str:
    raw = value.strip()
    if not raw:
        raise ToolExecutionError("文档路径不能为空", code="validation_error")

    if raw.startswith(("http://", "https://")):
        parts = urlsplit(raw)
        if parts.scheme.lower() != "https" or (parts.hostname or "").lower() != OPENFIC_DOCS_HOST:
            raise ToolExecutionError(
                "read_openfic_doc 仅允许读取 OpenFic 官方文档站页面",
                code="validation_error",
            )
        if parts.username is not None or parts.password is not None:
            raise ToolExecutionError("文档路径不允许包含凭据", code="validation_error")
        if parts.query:
            raise ToolExecutionError("文档路径不允许包含查询参数", code="validation_error")
        if not parts.path.startswith(f"{OPENFIC_DOCS_PREFIX}/") and parts.path != OPENFIC_DOCS_PREFIX:
            raise ToolExecutionError(
                "read_openfic_doc 仅允许读取 /docs/ 下的文档页面",
                code="validation_error",
            )
        raw_path = parts.path[len(OPENFIC_DOCS_PREFIX) :]
    else:
        if "?" in raw:
            raise ToolExecutionError("文档路径不允许包含查询参数", code="validation_error")
        raw_path = raw.split("#", 1)[0]
        if raw_path.startswith(f"{OPENFIC_DOCS_PREFIX}/"):
            raw_path = raw_path[len(OPENFIC_DOCS_PREFIX) :]
        elif raw_path.startswith("docs/"):
            raw_path = raw_path[len("docs/") :]

    if "\\" in raw_path or "\x00" in raw_path:
        raise ToolExecutionError("文档路径格式无效", code="validation_error")

    normalized = raw_path.strip("/")
    if not normalized:
        return "index"

    for suffix in (".mdx", ".md"):
        if normalized.endswith(suffix):
            normalized = normalized[: -len(suffix)]
            break

    normalized = normalized.strip("/")
    if not normalized:
        return "index"

    if not _VALID_DOC_PATH_PATTERN.fullmatch(normalized):
        raise ToolExecutionError("文档路径包含不支持的字符", code="validation_error")

    segments = normalized.split("/")
    if any(segment in {"", ".", ".."} for segment in segments):
        raise ToolExecutionError("文档路径不合法", code="validation_error")

    return "/".join(segments)


def build_doc_markdown_url(doc_path: str) -> str:
    return f"{OPENFIC_DOCS_BASE_URL}/{doc_path}.md"


def strip_mintlify_frontmatter(markdown: str) -> str:
    cleaned = markdown
    match = _FRONTMATTER_PATTERN.match(cleaned)
    if match and re.search(r"^agent\s*:", match.group(1), re.MULTILINE):
        cleaned = cleaned[match.end() :]
    cleaned = _DOCS_INDEX_NOTE_PATTERN.sub("", cleaned, count=1)
    return cleaned.strip()


def extract_doc_title(markdown: str, fallback_path: str) -> str:
    match = _DOC_TITLE_PATTERN.search(markdown)
    if match:
        return match.group(1).strip()
    return fallback_path


def parse_search_results(markdown: str, *, max_results: int) -> list[DocSearchResult]:
    matches = list(_RESULT_HEADER_PATTERN.finditer(markdown))
    if not matches:
        return []

    items: list[DocSearchResult] = []
    for index, match in enumerate(matches):
        body_start = match.end()
        body_end = matches[index + 1].start() if index + 1 < len(matches) else len(markdown)
        content = markdown[body_start:body_end].strip()
        raw_path = match.group("path").strip()
        try:
            normalized_path = normalize_doc_path(raw_path)
        except ToolExecutionError:
            normalized_path = raw_path.strip("/")
        score_text = match.group("score")
        score: float | None = None
        if score_text is not None:
            try:
                score = float(score_text)
            except ValueError:
                score = None
        items.append(
            DocSearchResult(
                title=match.group("title").strip(),
                path=normalized_path,
                source=match.group("source").strip(),
                score=score,
                content=content,
            )
        )

    items.sort(key=lambda item: (item.score is not None, item.score or 0.0), reverse=True)
    return items[:max_results]


async def _fetch_docs_text(
    url: str,
    *,
    params: dict[str, str] | None = None,
    trust_env: bool = True,
) -> tuple[str, str]:
    current_url = url
    current_params = params

    async with httpx.AsyncClient(
        timeout=DOCS_HTTP_TIMEOUT,
        follow_redirects=False,
        headers={
            "Accept": "text/markdown, text/plain",
            "User-Agent": DOCS_USER_AGENT,
        },
        trust_env=trust_env,
    ) as client:
        for _ in range(MAX_REDIRECTS + 1):
            try:
                response = await client.get(current_url, params=current_params)
            except httpx.TimeoutException as exc:
                raise ToolExecutionError(
                    "访问 OpenFic 官方文档超时，请稍后重试",
                    code="dependency_unavailable",
                ) from exc
            except httpx.HTTPError as exc:
                raise ToolExecutionError(
                    "无法连接 OpenFic 官方文档站，请检查网络或代理设置",
                    code="dependency_unavailable",
                ) from exc

            if response.status_code in {301, 302, 303, 307, 308}:
                location = response.headers.get("location")
                if not location:
                    raise ToolExecutionError(
                        "文档站重定向响应无效",
                        code="dependency_unavailable",
                    )
                next_url = urljoin(str(response.url), location)
                parts = urlsplit(next_url)
                if (
                    parts.scheme.lower() != "https"
                    or (parts.hostname or "").lower() != OPENFIC_DOCS_HOST
                    or (
                        not parts.path.startswith(f"{OPENFIC_DOCS_PREFIX}/")
                        and parts.path != OPENFIC_DOCS_PREFIX
                    )
                ):
                    raise ToolExecutionError(
                        "文档站重定向超出允许范围",
                        code="validation_error",
                    )
                current_url = urlunsplit(
                    (parts.scheme, parts.netloc, parts.path, parts.query, "")
                )
                current_params = None
                continue

            if response.status_code == 404:
                raise ToolExecutionError(
                    f"文档页面不存在: {current_url}",
                    code="not_found",
                )
            if response.status_code >= 400:
                raise ToolExecutionError(
                    f"文档站返回错误状态码: {response.status_code}",
                    code="dependency_unavailable",
                )

            return str(response.url), response.text

    raise ToolExecutionError("文档站重定向次数过多", code="dependency_unavailable")


async def search_docs(
    query: str,
    *,
    max_results: int = DEFAULT_SEARCH_MAX_RESULTS,
    trust_env: bool = True,
) -> list[DocSearchResult]:
    normalized_query = query.strip()
    if not normalized_query:
        raise ToolExecutionError("检索词不能为空", code="validation_error")

    _, body = await _fetch_docs_text(
        OPENFIC_DOCS_SEARCH_URL,
        params={"q": normalized_query},
        trust_env=trust_env,
    )
    return parse_search_results(body, max_results=max_results)


async def fetch_doc_page(
    path: str,
    *,
    trust_env: bool = True,
) -> FetchedDocPage:
    normalized_path = normalize_doc_path(path)
    url = build_doc_markdown_url(normalized_path)
    final_url, raw_markdown = await _fetch_docs_text(url, trust_env=trust_env)
    markdown = strip_mintlify_frontmatter(raw_markdown)
    title = extract_doc_title(markdown, normalized_path)
    return FetchedDocPage(
        path=normalized_path,
        url=final_url,
        title=title,
        markdown=markdown,
    )
