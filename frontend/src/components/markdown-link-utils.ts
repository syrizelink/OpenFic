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
