export type MarkdownLinkAction =
  | { kind: "anchor"; target: string }
  | { kind: "internal"; to: string }
  | { kind: "external"; url: string }
  | { kind: "invalid" };

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function slugifyHeadingText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function classifyMarkdownLink(rawHref: string): MarkdownLinkAction {
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: "invalid" };

  if (trimmed.startsWith("#")) {
    const target = safeDecodeURIComponent(trimmed.slice(1)).trim();
    return target ? { kind: "anchor", target } : { kind: "invalid" };
  }

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return { kind: "internal", to: trimmed };
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "mailto" || scheme === "tel") {
      return { kind: "external", url: trimmed };
    }
    if (scheme !== "http" && scheme !== "https") {
      return { kind: "invalid" };
    }
  } else if (!trimmed.startsWith("//")) {
    return { kind: "invalid" };
  }

  try {
    const base = typeof window !== "undefined" ? window.location.href : "http://localhost";
    const parsed = new URL(trimmed, base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { kind: "invalid" };
    }

    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      if (
        parsed.pathname === window.location.pathname &&
        parsed.search === window.location.search &&
        parsed.hash
      ) {
        const target = safeDecodeURIComponent(parsed.hash.slice(1)).trim();
        if (target) return { kind: "anchor", target };
      }
      return {
        kind: "internal",
        to: `${parsed.pathname}${parsed.search}${parsed.hash}`,
      };
    }

    return { kind: "external", url: parsed.href };
  } catch {
    return { kind: "invalid" };
  }
}

export function findAnchorHeadingElement(
  container: HTMLElement,
  target: string,
): HTMLElement | null {
  const normalizedTarget = target.trim();
  if (!normalizedTarget) return null;

  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    const byId = container.querySelector<HTMLElement>(`[id="${CSS.escape(normalizedTarget)}"]`);
    if (byId) return byId;
  }

  const lowerTarget = normalizedTarget.toLowerCase();
  const slugTarget = slugifyHeadingText(normalizedTarget);
  const headings = container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");

  for (const heading of headings) {
    const text = heading.textContent?.trim() ?? "";
    if (!text) continue;
    if (text.toLowerCase() === lowerTarget) return heading;
    if (slugTarget && slugifyHeadingText(text) === slugTarget) return heading;
  }

  return null;
}

function stripBasicInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .trim();
}

export function findAnchorHeadingOffsetInMarkdown(source: string, target: string): number | null {
  const normalizedTarget = target.trim();
  if (!normalizedTarget || !source) return null;

  const lowerTarget = normalizedTarget.toLowerCase();
  const slugTarget = slugifyHeadingText(normalizedTarget);
  const lines = source.split("\n");
  let offset = 0;
  let fence: { char: "`" | "~"; len: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lineOffset = offset;
    offset += line.length + 1;

    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.char &&
        fenceMatch[1].length >= fence.len &&
        /^\s*$/.test(fenceMatch[2])
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0] as "`" | "~";
      const info = fenceMatch[2];
      if (markerChar !== "`" || !info.includes("`")) {
        fence = { char: markerChar, len: fenceMatch[1].length };
        continue;
      }
    }

    let headingText: string | null = null;
    const atxMatch = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atxMatch) {
      headingText = atxMatch[1].trim();
    } else if (i + 1 < lines.length && line.trim().length > 0) {
      const nextLine = lines[i + 1] ?? "";
      if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(nextLine)) {
        headingText = line.trim();
      }
    }

    if (!headingText) continue;
    const plain = stripBasicInlineMarkdown(headingText);
    if (
      headingText.toLowerCase() === lowerTarget ||
      plain.toLowerCase() === lowerTarget ||
      (slugTarget &&
        (slugifyHeadingText(headingText) === slugTarget ||
          slugifyHeadingText(plain) === slugTarget))
    ) {
      return lineOffset;
    }
  }

  return null;
}
