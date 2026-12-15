import { createBundledHighlighter } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export interface HighlightedSourceToken {
  text: string;
  lightColor?: string;
  darkColor?: string;
  isBold?: boolean;
  isItalic?: boolean;
  textDecoration?: "underline" | "line-through";
}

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
