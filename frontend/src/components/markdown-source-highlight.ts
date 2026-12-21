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

const LIGHT_THEME = "one-light";
const DARK_THEME = "one-dark-pro";
const FOREGROUND_MASK = 0x00ff8000;
const FOREGROUND_OFFSET = 15;
const FONT_STYLE_MASK = 0x00007800;
const FONT_STYLE_OFFSET = 11;
const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;
const FONT_STYLE_STRIKETHROUGH = 8;
const MAX_TEXTMATE_LINE_LENGTH = 400;
const TEXTMATE_LINE_TIME_LIMIT_MS = 4;

interface SimpleThemePalette {
  text: string;
  heading: string;
  accent: string;
  emphasis: string;
  code: string;
  link: string;
  url: string;
  muted: string;
}

const SIMPLE_LIGHT_PALETTE: SimpleThemePalette = {
  text: "#383A42",
  heading: "#E45649",
  accent: "#986801",
  emphasis: "#A626A4",
  code: "#50A14F",
  link: "#4078F2",
  url: "#A626A4",
  muted: "#A0A1A7",
};

const SIMPLE_DARK_PALETTE: SimpleThemePalette = {
  text: "#ABB2BF",
  heading: "#E06C75",
  accent: "#D19A66",
  emphasis: "#C678DD",
  code: "#98C379",
  link: "#61AFEF",
  url: "#C678DD",
  muted: "#7F848E",
};

function pushSimpleToken(
  out: HighlightedSourceToken[],
  text: string,
  kind: keyof SimpleThemePalette,
  options?: {
    isBold?: boolean;
    isItalic?: boolean;
    textDecoration?: "underline" | "line-through";
  },
): void {
  if (!text) return;
  const lightColor = SIMPLE_LIGHT_PALETTE[kind];
  const darkColor = SIMPLE_DARK_PALETTE[kind];
  const prev = out[out.length - 1];
  if (
    prev &&
    prev.lightColor === lightColor &&
    prev.darkColor === darkColor &&
    prev.isBold === options?.isBold &&
    prev.isItalic === options?.isItalic &&
    prev.textDecoration === options?.textDecoration
  ) {
    prev.text += text;
    return;
  }
  out.push({
    text,
    lightColor,
    darkColor,
    isBold: options?.isBold,
    isItalic: options?.isItalic,
    textDecoration: options?.textDecoration,
  });
}

function tokenizeLineLinearFallback(line: string): HighlightedSourceToken[] {
  const len = line.length;
  if (len === 0) return [];
  const out: HighlightedSourceToken[] = [];
  let cursor = 0;

  // Handle common block prefixes in O(1).
  if (line.startsWith("#")) {
    let hashes = 0;
    while (hashes < len && hashes < 6 && line.charCodeAt(hashes) === 35) {
      hashes += 1;
    }
    if (hashes > 0 && hashes < len && line.charCodeAt(hashes) === 32) {
      pushSimpleToken(out, line, "heading", { isBold: true });
      return out;
    }
  }

  let leading = 0;
  while (leading < len && (line.charCodeAt(leading) === 32 || line.charCodeAt(leading) === 9)) {
    leading += 1;
  }
  if (leading < len) {
    const ch = line.charCodeAt(leading);
    if (ch === 62 /* > */) {
      const end =
        leading + 1 < len && line.charCodeAt(leading + 1) === 32 ? leading + 2 : leading + 1;
      pushSimpleToken(out, line.slice(0, end), "muted");
      cursor = end;
    } else if (
      (ch === 45 || ch === 42 || ch === 43) &&
      leading + 1 < len &&
      line.charCodeAt(leading + 1) === 32
    ) {
      pushSimpleToken(out, line.slice(0, leading + 2), "heading");
      cursor = leading + 2;
    }
  }

  // Strictly O(N) forward-only scan without regex backtracking or suffix rescanning.
  let plainStart = cursor;
  let noMoreBacktick = false;
  let noMoreDoubleStar = false;
  let noMoreStar = false;
  let noMoreDoubleTilde = false;
  let noMoreCloseBracket = false;
  let noMoreCloseParen = false;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      pushSimpleToken(out, line.slice(plainStart, end), "text");
    }
  };

  while (cursor < len) {
    const ch = line.charCodeAt(cursor);

    // Inline code: `...`
    if (ch === 96 /* ` */ && !noMoreBacktick) {
      const close = line.indexOf("`", cursor + 1);
      if (close > cursor) {
        flushPlain(cursor);
        pushSimpleToken(out, line.slice(cursor, close + 1), "code");
        cursor = close + 1;
        plainStart = cursor;
        continue;
      }
      noMoreBacktick = true;
    }

    // Bold: **...**
    if (
      ch === 42 /* * */ &&
      !noMoreDoubleStar &&
      cursor + 1 < len &&
      line.charCodeAt(cursor + 1) === 42
    ) {
      const close = line.indexOf("**", cursor + 2);
      if (close > cursor + 2) {
        flushPlain(cursor);
        pushSimpleToken(out, line.slice(cursor, close + 2), "accent", { isBold: true });
        cursor = close + 2;
        plainStart = cursor;
        continue;
      }
      if (close === -1) noMoreDoubleStar = true;
    }

    // Italic: *...*
    if (ch === 42 /* * */ && !noMoreStar) {
      const close = line.indexOf("*", cursor + 1);
      if (close > cursor + 1) {
        flushPlain(cursor);
        pushSimpleToken(out, line.slice(cursor, close + 1), "emphasis", { isItalic: true });
        cursor = close + 1;
        plainStart = cursor;
        continue;
      }
      if (close === -1) noMoreStar = true;
    }

    // Strikethrough: ~~...~~
    if (
      ch === 126 /* ~ */ &&
      !noMoreDoubleTilde &&
      cursor + 1 < len &&
      line.charCodeAt(cursor + 1) === 126
    ) {
      const close = line.indexOf("~~", cursor + 2);
      if (close > cursor + 2) {
        flushPlain(cursor);
        pushSimpleToken(out, line.slice(cursor, close + 2), "muted", {
          textDecoration: "line-through",
        });
        cursor = close + 2;
        plainStart = cursor;
        continue;
      }
      if (close === -1) noMoreDoubleTilde = true;
    }

    // Link or footnote: [text](url) or [^label]
    if (ch === 91 /* [ */ && !noMoreCloseBracket) {
      if (cursor + 1 < len && line.charCodeAt(cursor + 1) === 94 /* ^ */) {
        const closeBracket = line.indexOf("]", cursor + 2);
        if (closeBracket > cursor + 2) {
          flushPlain(cursor);
          pushSimpleToken(out, line.slice(cursor, closeBracket + 1), "link");
          cursor = closeBracket + 1;
          plainStart = cursor;
          continue;
        }
        if (closeBracket === -1) noMoreCloseBracket = true;
      } else {
        const closeBracket = line.indexOf("]", cursor + 1);
        if (closeBracket === -1) {
          noMoreCloseBracket = true;
        } else if (
          closeBracket > cursor &&
          !noMoreCloseParen &&
          closeBracket + 1 < len &&
          line.charCodeAt(closeBracket + 1) === 40 /* ( */
        ) {
          const closeParen = line.indexOf(")", closeBracket + 2);
          if (closeParen > closeBracket + 1) {
            flushPlain(cursor);
            pushSimpleToken(out, "[", "accent");
            pushSimpleToken(out, line.slice(cursor + 1, closeBracket), "link");
            pushSimpleToken(out, "](", "accent");
            pushSimpleToken(out, line.slice(closeBracket + 2, closeParen), "url", {
              textDecoration: "underline",
            });
            pushSimpleToken(out, ")", "accent");
            cursor = closeParen + 1;
            plainStart = cursor;
            continue;
          }
          if (closeParen === -1) noMoreCloseParen = true;
        }
      }
    }

    cursor += 1;
  }

  flushPlain(len);
  return out;
}

function isFencedCodeDelimiter(line: string): boolean {
  let i = 0;
  while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
    i += 1;
  }
  if (i + 2 >= line.length) return false;
  const c0 = line.charCodeAt(i);
  return (
    (c0 === 96 || c0 === 126) && line.charCodeAt(i + 1) === c0 && line.charCodeAt(i + 2) === c0
  );
}

function probeMultilineRuleStack(
  grammar: TextMateGrammar,
  lineText: string,
  prevStack: TextMateRuleStack | null,
): TextMateRuleStack | null {
  const lastCloseComment = lineText.lastIndexOf("-->");
  const lastOpenComment = lineText.lastIndexOf("<!--");
  if (lastCloseComment !== -1 && lastCloseComment > lastOpenComment) {
    const probe = grammar.tokenizeLine2("-->", prevStack, TEXTMATE_LINE_TIME_LIMIT_MS);
    return probe.stoppedEarly ? prevStack : probe.ruleStack;
  }
  if (lastOpenComment !== -1 && lastOpenComment > lastCloseComment) {
    const probeText = lastOpenComment === 0 ? "<!--" : "x<!--";
    const probe = grammar.tokenizeLine2(probeText, prevStack, TEXTMATE_LINE_TIME_LIMIT_MS);
    return probe.stoppedEarly ? prevStack : probe.ruleStack;
  }
  return prevStack;
}

interface TextMateRuleStack {
  equals: (other: TextMateRuleStack) => boolean;
}

interface TextMateTokenizeLine2Result {
  tokens: Uint32Array;
  ruleStack: TextMateRuleStack;
  stoppedEarly?: boolean;
}

interface TextMateGrammar {
  tokenizeLine2: (
    lineText: string,
    prevState: TextMateRuleStack | null,
    timeLimit?: number,
  ) => TextMateTokenizeLine2Result;
}

interface ShikiInternalContext {
  getLanguage: (name: string) => TextMateGrammar;
  setTheme: (name: string) => { colorMap: string[] };
}

interface ThemeTokenCache {
  colorMap: string[];
  rawTokens: (Uint32Array | null)[];
  stacks: (TextMateRuleStack | null)[];
  fallbackFlags: boolean[];
}

export interface MarkdownSourceHighlightCache {
  highlighterReady: boolean;
  lineTexts: string[];
  light: ThemeTokenCache;
  dark: ThemeTokenCache;
  mergedLines: HighlightedSourceToken[][];
}

export function createMarkdownSourceHighlightCache(): MarkdownSourceHighlightCache {
  return {
    highlighterReady: false,
    lineTexts: [],
    light: { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] },
    dark: { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] },
    mergedLines: [],
  };
}

export function resetMarkdownSourceHighlightCache(cache: MarkdownSourceHighlightCache): void {
  cache.highlighterReady = false;
  cache.lineTexts = [];
  cache.light = { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] };
  cache.dark = { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] };
  cache.mergedLines = [];
}

const createMarkdownHighlighter = createBundledHighlighter({
  engine: () => createJavaScriptRegexEngine({ forgiving: true }),
  langs: {
    markdown: () => import("shiki/langs/markdown"),
  },
  themes: {
    [LIGHT_THEME]: () => import("shiki/themes/one-light"),
    [DARK_THEME]: () => import("shiki/themes/one-dark-pro"),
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
      themes: [LIGHT_THEME, DARK_THEME],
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

function areTokenLinesEqual(
  a: readonly HighlightedSourceToken[],
  b: readonly HighlightedSourceToken[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.text !== right.text ||
      left.lightColor !== right.lightColor ||
      left.darkColor !== right.darkColor ||
      left.isBold !== right.isBold ||
      left.isItalic !== right.isItalic ||
      left.textDecoration !== right.textDecoration
    ) {
      return false;
    }
  }
  return true;
}

function reuseUnchangedLines(
  nextLines: HighlightedSourceToken[][],
  prevLines?: readonly HighlightedSourceToken[][],
): HighlightedSourceToken[][] {
  if (!prevLines || prevLines.length === 0) return nextLines;
  for (let i = 0; i < nextLines.length; i += 1) {
    const prev = prevLines[i];
    if (prev && areTokenLinesEqual(prev, nextLines[i])) {
      nextLines[i] = prev;
    }
  }
  return nextLines;
}

function updateThemeCacheIncremental(
  ctx: ShikiInternalContext,
  grammar: TextMateGrammar,
  themeName: string,
  prevCache: ThemeTokenCache,
  nextLineTexts: string[],
  commonPrefix: number,
  commonSuffix: number,
): { cache: ThemeTokenCache; retokenizedEnd: number } {
  const { colorMap } = ctx.setTheme(themeName);
  const nextLen = nextLineTexts.length;
  const prevLen = prevCache.stacks.length;
  const nextDirtyEnd = nextLen - commonSuffix;
  const indexShift = prevLen - nextLen;

  const nextRawTokens = new Array<Uint32Array | null>(nextLen);
  const nextStacks = new Array<TextMateRuleStack | null>(nextLen);
  const nextFallbackFlags = new Array<boolean>(nextLen);

  for (let i = 0; i < commonPrefix; i += 1) {
    nextRawTokens[i] = prevCache.rawTokens[i];
    nextStacks[i] = prevCache.stacks[i];
    nextFallbackFlags[i] = prevCache.fallbackFlags[i];
  }

  let ruleStack: TextMateRuleStack | null = commonPrefix > 0 ? nextStacks[commonPrefix - 1] : null;
  let lineIdx = commonPrefix;

  while (lineIdx < nextLen) {
    const lineText = nextLineTexts[lineIdx];
    const shouldBypassTextMate =
      lineText.length > MAX_TEXTMATE_LINE_LENGTH && !isFencedCodeDelimiter(lineText);

    if (shouldBypassTextMate) {
      const nextStack = probeMultilineRuleStack(grammar, lineText, ruleStack);
      nextRawTokens[lineIdx] = null;
      nextStacks[lineIdx] = nextStack;
      nextFallbackFlags[lineIdx] = true;
      ruleStack = nextStack;
      lineIdx += 1;
    } else {
      const result = grammar.tokenizeLine2(lineText, ruleStack, TEXTMATE_LINE_TIME_LIMIT_MS);
      if (result.stoppedEarly) {
        const nextStack = probeMultilineRuleStack(grammar, lineText, ruleStack);
        nextRawTokens[lineIdx] = null;
        nextStacks[lineIdx] = nextStack;
        nextFallbackFlags[lineIdx] = true;
        ruleStack = nextStack;
      } else {
        nextRawTokens[lineIdx] = result.tokens;
        nextStacks[lineIdx] = result.ruleStack;
        nextFallbackFlags[lineIdx] = false;
        ruleStack = result.ruleStack;
      }
      lineIdx += 1;
    }

    if (lineIdx >= nextDirtyEnd) {
      const oldIdx = lineIdx - 1 + indexShift;
      if (oldIdx >= 0 && oldIdx < prevLen) {
        const nextStack = nextStacks[lineIdx - 1];
        const prevStack = prevCache.stacks[oldIdx];
        if (
          (nextStack === null && prevStack === null) ||
          (nextStack !== null && prevStack !== null && nextStack.equals(prevStack))
        ) {
          break;
        }
      }
    }
  }

  const retokenizedEnd = lineIdx;
  for (let i = lineIdx; i < nextLen; i += 1) {
    const oldIdx = i + indexShift;
    nextRawTokens[i] = prevCache.rawTokens[oldIdx];
    nextStacks[i] = prevCache.stacks[oldIdx];
    nextFallbackFlags[i] = prevCache.fallbackFlags[oldIdx];
  }

  return {
    cache: {
      colorMap,
      rawTokens: nextRawTokens,
      stacks: nextStacks,
      fallbackFlags: nextFallbackFlags,
    },
    retokenizedEnd,
  };
}

function mergeLineTokens(
  lineText: string,
  lightTokens: Uint32Array,
  lightColorMap: string[],
  darkTokens: Uint32Array,
  darkColorMap: string[],
): HighlightedSourceToken[] {
  const len = lineText.length;
  if (len === 0) return [];

  const result: HighlightedSourceToken[] = [];
  let lIdx = 0;
  let dIdx = 0;
  let cursor = 0;

  while (cursor < len) {
    while (lIdx + 2 < lightTokens.length && lightTokens[lIdx + 2] <= cursor) {
      lIdx += 2;
    }
    while (dIdx + 2 < darkTokens.length && darkTokens[dIdx + 2] <= cursor) {
      dIdx += 2;
    }

    const lEnd = lIdx + 2 < lightTokens.length ? lightTokens[lIdx + 2] : len;
    const dEnd = dIdx + 2 < darkTokens.length ? darkTokens[dIdx + 2] : len;
    const segEnd = Math.min(len, lEnd, dEnd);
    if (segEnd <= cursor) break;

    const lMeta = lightTokens[lIdx + 1] ?? 0;
    const dMeta = darkTokens[dIdx + 1] ?? 0;
    const lFgIdx = (lMeta & FOREGROUND_MASK) >>> FOREGROUND_OFFSET;
    const dFgIdx = (dMeta & FOREGROUND_MASK) >>> FOREGROUND_OFFSET;
    const lStyle = (lMeta & FONT_STYLE_MASK) >>> FONT_STYLE_OFFSET;
    const dStyle = (dMeta & FONT_STYLE_MASK) >>> FONT_STYLE_OFFSET;

    const isBold =
      Boolean(lStyle & FONT_STYLE_BOLD) || Boolean(dStyle & FONT_STYLE_BOLD) || undefined;
    const isItalic =
      Boolean(lStyle & FONT_STYLE_ITALIC) || Boolean(dStyle & FONT_STYLE_ITALIC) || undefined;
    const lightDecoration: HighlightedSourceToken["textDecoration"] =
      lStyle & FONT_STYLE_UNDERLINE
        ? "underline"
        : lStyle & FONT_STYLE_STRIKETHROUGH
          ? "line-through"
          : undefined;
    const darkDecoration: HighlightedSourceToken["textDecoration"] =
      dStyle & FONT_STYLE_UNDERLINE
        ? "underline"
        : dStyle & FONT_STYLE_STRIKETHROUGH
          ? "line-through"
          : undefined;

    result.push({
      text: lineText.slice(cursor, segEnd),
      lightColor: lightColorMap[lFgIdx],
      darkColor: darkColorMap[dFgIdx],
      isBold,
      isItalic,
      textDecoration: lightDecoration ?? darkDecoration,
    });

    cursor = segEnd;
  }

  return result;
}

export function highlightMarkdownSourceLinesIncremental(
  source: string,
  cache: MarkdownSourceHighlightCache,
): HighlightedSourceToken[][] {
  if (!source) {
    resetMarkdownSourceHighlightCache(cache);
    return [[]];
  }
  if (!resolvedHighlighter) {
    const plain = reuseUnchangedLines(toPlainLines(source), cache.mergedLines);
    cache.highlighterReady = false;
    cache.mergedLines = plain;
    return plain;
  }

  try {
    const ctx = resolvedHighlighter.getInternalContext() as unknown as ShikiInternalContext;
    const grammar = ctx.getLanguage("markdown");
    const nextLineTexts = source.split("\n");
    const nextLen = nextLineTexts.length;
    const prevLineTexts = cache.highlighterReady ? cache.lineTexts : [];
    const prevLen = prevLineTexts.length;

    let commonPrefix = 0;
    const minLen = Math.min(prevLen, nextLen);
    while (commonPrefix < minLen && prevLineTexts[commonPrefix] === nextLineTexts[commonPrefix]) {
      commonPrefix += 1;
    }

    let commonSuffix = 0;
    const maxSuffix = minLen - commonPrefix;
    while (
      commonSuffix < maxSuffix &&
      prevLineTexts[prevLen - 1 - commonSuffix] === nextLineTexts[nextLen - 1 - commonSuffix]
    ) {
      commonSuffix += 1;
    }

    if (prevLen === nextLen && commonPrefix === nextLen) {
      return cache.mergedLines;
    }

    const canIncremental = cache.highlighterReady && cache.light.stacks.length === prevLen;
    const effectivePrefix = canIncremental ? commonPrefix : 0;
    const effectiveSuffix = canIncremental ? commonSuffix : 0;
    const prevLight: ThemeTokenCache = canIncremental
      ? cache.light
      : { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] };
    const prevDark: ThemeTokenCache = canIncremental
      ? cache.dark
      : { colorMap: [], rawTokens: [], stacks: [], fallbackFlags: [] };

    const lightResult = updateThemeCacheIncremental(
      ctx,
      grammar,
      LIGHT_THEME,
      prevLight,
      nextLineTexts,
      effectivePrefix,
      effectiveSuffix,
    );
    const darkResult = updateThemeCacheIncremental(
      ctx,
      grammar,
      DARK_THEME,
      prevDark,
      nextLineTexts,
      effectivePrefix,
      effectiveSuffix,
    );

    const mergeEnd = Math.max(
      nextLen - effectiveSuffix,
      lightResult.retokenizedEnd,
      darkResult.retokenizedEnd,
    );
    const indexShift = prevLen - nextLen;
    const nextMergedLines = new Array<HighlightedSourceToken[]>(nextLen);

    for (let i = 0; i < effectivePrefix; i += 1) {
      nextMergedLines[i] = cache.mergedLines[i];
    }

    for (let i = effectivePrefix; i < mergeEnd; i += 1) {
      const lightRaw = lightResult.cache.rawTokens[i];
      const darkRaw = darkResult.cache.rawTokens[i];
      const merged =
        lightResult.cache.fallbackFlags[i] ||
        darkResult.cache.fallbackFlags[i] ||
        lightRaw === null ||
        darkRaw === null
          ? tokenizeLineLinearFallback(nextLineTexts[i])
          : mergeLineTokens(
              nextLineTexts[i],
              lightRaw,
              lightResult.cache.colorMap,
              darkRaw,
              darkResult.cache.colorMap,
            );
      const oldIdx = i + indexShift;
      const prevCandidate =
        canIncremental && i < effectivePrefix
          ? cache.mergedLines[i]
          : canIncremental && i >= nextLen - effectiveSuffix && oldIdx >= 0 && oldIdx < prevLen
            ? cache.mergedLines[oldIdx]
            : undefined;
      nextMergedLines[i] =
        prevCandidate && areTokenLinesEqual(prevCandidate, merged) ? prevCandidate : merged;
    }

    for (let i = mergeEnd; i < nextLen; i += 1) {
      const oldIdx = i + indexShift;
      nextMergedLines[i] = cache.mergedLines[oldIdx];
    }

    cache.highlighterReady = true;
    cache.lineTexts = nextLineTexts;
    cache.light = lightResult.cache;
    cache.dark = darkResult.cache;
    cache.mergedLines = nextMergedLines;
    return nextMergedLines;
  } catch {
    resetMarkdownSourceHighlightCache(cache);
    return toPlainLines(source);
  }
}

export function highlightMarkdownSourceLines(
  source: string,
  prevLines?: readonly HighlightedSourceToken[][],
): HighlightedSourceToken[][] {
  if (!source) return [[]];
  if (!resolvedHighlighter) return reuseUnchangedLines(toPlainLines(source), prevLines);

  try {
    const { tokens } = resolvedHighlighter.codeToTokens(source, {
      lang: "markdown",
      themes: {
        light: LIGHT_THEME,
        dark: DARK_THEME,
      },
    });

    const nextLines: HighlightedSourceToken[][] = tokens.map((line) =>
      line
        .filter((token) => token.content.length > 0)
        .map((token): HighlightedSourceToken => {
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
          const textDecoration: HighlightedSourceToken["textDecoration"] =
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
    return reuseUnchangedLines(nextLines, prevLines);
  } catch {
    return reuseUnchangedLines(toPlainLines(source), prevLines);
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
