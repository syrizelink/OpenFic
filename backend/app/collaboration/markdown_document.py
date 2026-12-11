"""Edit Markdown text using Yjs-compatible Text CRDTs inside Python."""

from pycrdt import Doc, Text

from app.core.editor_content_limits import validate_editor_content
from app.core.errors import ConflictError


def _normalize_newlines(content: str) -> str:
    return content.replace("\r\n", "\n").replace("\r", "\n")


def new_markdown_document(content: str = "", state: bytes | None = None) -> Doc:
    document = Doc({"markdown": Text()})
    if state is not None:
        document.apply_update(state)
    else:
        normalized = _normalize_newlines(content)
        if normalized:
            text = document.get("markdown", type=Text)
            with document.transaction():
                text.insert(0, normalized)
    markdown_text_of(document)
    return document


def clone_markdown_document(document: Doc) -> Doc:
    return new_markdown_document(state=document.get_update())


def markdown_text_of(document: Doc) -> str:
    text = document.get("markdown", type=Text)
    chunks: list[str] = []
    for value, attributes in text.diff():
        if not isinstance(value, str) or attributes:
            raise ValueError("协同 Markdown 文档仅支持纯文本")
        chunks.append(value)
    content = "".join(chunks)
    validate_editor_content(content)
    return content


def replace_markdown_range(
    document: Doc, start: int, end: int, replacement: str
) -> None:
    text = document.get("markdown", type=Text)
    current = str(text)
    if start < 0 or end < start or end > len(current):
        raise ValueError("无效的文档编辑位置")
    left_utf8 = len(current[:start].encode("utf-8"))
    right_utf8 = len(current[:end].encode("utf-8"))
    normalized = _normalize_newlines(replacement)
    with document.transaction():
        if right_utf8 > left_utf8:
            del text[left_utf8:right_utf8]
        if normalized:
            text.insert(left_utf8, normalized)


def replace_markdown_exact(
    document: Doc, old: str, new: str, replace_all: bool = False
) -> None:
    old_normalized = _normalize_newlines(old)
    if not old_normalized:
        raise ConflictError("old_content 不能为空")
    new_normalized = _normalize_newlines(new)
    content = markdown_text_of(document)
    matches = []
    start = 0
    while (position := content.find(old_normalized, start)) != -1:
        matches.append(position)
        start = position + len(old_normalized)
    if not matches:
        raise ConflictError("目标文本已改变或不存在，请重新读取文档")
    if not replace_all and len(matches) != 1:
        raise ConflictError("目标文本不唯一，请提供更多上下文")
    validate_editor_content(
        content.replace(old_normalized, new_normalized)
        if replace_all
        else content.replace(old_normalized, new_normalized, 1)
    )
    for position in reversed(matches):
        replace_markdown_range(
            document, position, position + len(old_normalized), new_normalized
        )
    markdown_text_of(document)


def replace_markdown_content(document: Doc, new_content: str) -> None:
    """Apply a minimal common-prefix/suffix splice so unaffected CRDT identities survive."""
    current = markdown_text_of(document)
    target = _normalize_newlines(new_content)
    validate_editor_content(target)
    if current == target:
        return
    prefix = 0
    limit = min(len(current), len(target))
    while prefix < limit and current[prefix] == target[prefix]:
        prefix += 1
    suffix = 0
    remaining = limit - prefix
    while (
        suffix < remaining
        and current[len(current) - 1 - suffix] == target[len(target) - 1 - suffix]
    ):
        suffix += 1
    replace_markdown_range(
        document,
        prefix,
        len(current) - suffix,
        target[prefix : len(target) - suffix],
    )
    markdown_text_of(document)
