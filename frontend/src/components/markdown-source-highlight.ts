import { createBundledHighlighter } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

import type { SearchMatchRange } from "./search-and-replace";

export interface HighlightedSourceToken {
  text: string;
  lightColor?: string;
  darkColor?: string;
  isBold?: boolean;
  isItalic?: boolean;
  textDecoration?: "underline" | "line-through";
}

export interface HighlightedSourceMatchGroup {
  searchMatch: "normal" | "current";
  tokens: HighlightedSourceToken[];
}

export type HighlightedSourcePart = HighlightedSourceToken | HighlightedSourceMatchGroup;

const createMarkdownHighlighter = createBundledHighlighter({
  engine: () => createJavaScriptRegexEngine({ forgiving: true }),
  langs: {
    markdown: () => import("shiki/langs/markdown"),
  },
  themes: {
    "one-light": () => import("shiki/themes/one-light"),
    "one-dark-pro": () => import("shiki/themes/one-dark-pro"),
  },
});

type MarkdownShikiHighlighter = Awaited<ReturnType<typeof createMarkdownHighlighter>>;

let resolvedHighlighter: MarkdownShikiHighlighter | null = null;
let pendingHighlighterPromise: Promise<MarkdownShikiHighlighter | null> | null = null;

export function isMarkdownSourceHighlighterReady(): boolean {
  return resolvedHighlighter !== null;
}

export function ensureMarkdownSourceHighlighter(): Promise<void> {
  if (resolvedHighlighter) return Promise.resolve();
  if (!pendingHighlighterPromise) {
    pendingHighlighterPromise = createMarkdownHighlighter({
      langs: ["markdown"],
      themes: ["one-light", "one-dark-pro"],
    })
      .then((highlighter) => {
        resolvedHighlighter = highlighter;
        return highlighter;
      })
      .catch((error) => {
        console.error("[OpenFic Markdown] Failed to load source highlighter:", error);
        pendingHighlighterPromise = null;
        return null;
      });
  }
  return pendingHighlighterPromise.then(() => undefined);
}

function toPlainLines(source: string): HighlightedSourceToken[][] {
  if (!source) return [[]];
  return source.split("\n").map((line) => (line.length > 0 ? [{ text: line }] : []));
}

export function highlightMarkdownSourceLines(source: string): HighlightedSourceToken[][] {
  if (!source) return [[]];
  if (!resolvedHighlighter) return toPlainLines(source);

  try {
    const { tokens } = resolvedHighlighter.codeToTokens(source, {
      lang: "markdown",
      themes: {
        light: "one-light",
        dark: "one-dark-pro",
      },
    });

    return tokens.map((line) =>
      line
        .filter((token) => token.content.length > 0)
        .map((token) => {
          const style = token.htmlStyle ?? {};
          const lightColor = style.color ?? token.color;
          const darkColor = style["--shiki-dark"];
          const isBold =
            style["--shiki-light-font-weight"] === "bold" ||
            style["--shiki-dark-font-weight"] === "bold" ||
            style["font-weight"] === "bold";
          const isItalic =
            style["--shiki-light-font-style"] === "italic" ||
            style["--shiki-dark-font-style"] === "italic" ||
            style["font-style"] === "italic";
          const rawDecoration =
            style["--shiki-light-text-decoration"] ??
            style["--shiki-dark-text-decoration"] ??
            style["text-decoration"];
          const textDecoration =
            rawDecoration === "underline" || rawDecoration === "line-through"
              ? rawDecoration
              : undefined;

          return {
            text: token.content,
            lightColor,
            darkColor,
            isBold: isBold || undefined,
            isItalic: isItalic || undefined,
            textDecoration,
          };
        }),
    );
  } catch {
    return toPlainLines(source);
  }
}

export function applySearchHighlightsToLines(
  lines: HighlightedSourceToken[][],
  matches: SearchMatchRange[],
  currentMatchIndex: number,
): HighlightedSourcePart[][] {
  if (matches.length === 0) return lines;

  let matchIndex = 0;
  let offset = 0;

  return lines.map((lineTokens) => {
    const lineStart = offset;
    let lineLength = 0;
    for (let i = 0; i < lineTokens.length; i += 1) {
      lineLength += lineTokens[i].text.length;
    }
    const lineEnd = lineStart + lineLength;

    while (matchIndex < matches.length && matches[matchIndex].to <= lineStart) {
      matchIndex += 1;
    }

    // Fast path: no match overlaps this line, reuse the original array reference for React.memo.
    if (matchIndex >= matches.length || matches[matchIndex].from >= lineEnd) {
      offset = lineEnd + 1;
      return lineTokens;
    }

    const parts: HighlightedSourcePart[] = [];
    let activeGroup: HighlightedSourceMatchGroup | null = null;
    let activeMatchIndex = -1;

    const pushMatchedToken = (token: HighlightedSourceToken, localMatchIndex: number) => {
      if (activeGroup && activeMatchIndex === localMatchIndex) {
        activeGroup.tokens.push(token);
        return;
      }
      activeGroup = {
        searchMatch: localMatchIndex === currentMatchIndex ? "current" : "normal",
        tokens: [token],
      };
      activeMatchIndex = localMatchIndex;
      parts.push(activeGroup);
    };

    const pushPlainToken = (token: HighlightedSourceToken) => {
      activeGroup = null;
      activeMatchIndex = -1;
      parts.push(token);
    };

    for (const token of lineTokens) {
      const tokenStart = offset;
      const tokenEnd = tokenStart + token.text.length;
      offset = tokenEnd;

      if (token.text.length === 0) continue;

      while (matchIndex < matches.length && matches[matchIndex].to <= tokenStart) {
        matchIndex += 1;
      }

      let localMatchIndex = matchIndex;
      let cursor = tokenStart;

      while (localMatchIndex < matches.length && matches[localMatchIndex].from < tokenEnd) {
        const match = matches[localMatchIndex];
        const overlapStart = Math.max(cursor, match.from);
        const overlapEnd = Math.min(tokenEnd, match.to);

        if (overlapStart > cursor) {
          pushPlainToken({
            ...token,
            text: token.text.slice(cursor - tokenStart, overlapStart - tokenStart),
          });
        }
        if (overlapEnd > overlapStart) {
          pushMatchedToken(
            {
              ...token,
              text: token.text.slice(overlapStart - tokenStart, overlapEnd - tokenStart),
            },
            localMatchIndex,
          );
          cursor = overlapEnd;
        }
        if (match.to <= tokenEnd) {
          localMatchIndex += 1;
        } else {
          break;
        }
      }

      if (cursor < tokenEnd) {
        pushPlainToken(
          cursor === tokenStart
            ? token
            : {
                ...token,
                text: token.text.slice(cursor - tokenStart),
              },
        );
      }
    }

    offset += 1;
    return parts;
  });
}
