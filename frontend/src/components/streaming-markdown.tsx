import { cjk } from "@streamdown/cjk";
import { createMathPlugin } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { memo } from "react";
import {
  Streamdown,
  type AnimateOptions,
  type LinkSafetyConfig,
  type PluginConfig,
  type UrlTransform,
} from "streamdown";

import "katex/dist/katex.min.css";

import { createLimitedCodePlugin } from "@/lib/limited-code-highlighter";

import { ExternalLinkSafetyDialog } from "./external-link-safety-dialog";
import { STREAMDOWN_REMARK_PLUGINS } from "./streaming-markdown-config";

import "./streaming-markdown.css";

interface StreamingMarkdownProps {
  content: string;
  isStreaming?: boolean;
  className?: string;
  urlTransform?: UrlTransform;
  showImageDownload?: boolean;
}

const STREAMING_ANIMATION: AnimateOptions = {
  animation: "blurIn",
  duration: 200,
  easing: "ease-out",
  sep: "word",
};

const STREAMDOWN_PLUGINS: PluginConfig = {
  cjk,
  code: createLimitedCodePlugin(),
  math: createMathPlugin({ singleDollarTextMath: true }),
  mermaid,
};

const STREAMDOWN_CONTROLS_BASE = {
  code: false,
  table: false,
  mermaid: {
    copy: false,
    download: false,
    fullscreen: false,
    panZoom: true,
  },
};

const STREAMDOWN_CONTROLS_WITH_IMAGE = {
  ...STREAMDOWN_CONTROLS_BASE,
  image: true,
};

const STREAMDOWN_CONTROLS_NO_IMAGE = {
  ...STREAMDOWN_CONTROLS_BASE,
  image: false,
};

const STREAMDOWN_LINK_SAFETY: LinkSafetyConfig = {
  enabled: true,
  renderModal: (props) => <ExternalLinkSafetyDialog {...props} />,
};

// streamdown@2.7.0 still invokes parseMarkdownIntoBlocks in mode="static" even though
// static rendering never reads the resulting block array (when isAnimating is false).
// Re-verify this bypass if streamdown is upgraded.
const STATIC_PARSE_BLOCKS_NOOP = (): string[] => [];

export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  isStreaming = false,
  className,
  urlTransform,
  showImageDownload = true,
}: StreamingMarkdownProps) {
  const markdownClassName = className ? `streaming-markdown ${className}` : "streaming-markdown";

  return (
    <Streamdown
      animated={isStreaming ? STREAMING_ANIMATION : false}
      className={markdownClassName}
      controls={showImageDownload ? STREAMDOWN_CONTROLS_WITH_IMAGE : STREAMDOWN_CONTROLS_NO_IMAGE}
      data-streaming={isStreaming ? "true" : undefined}
      isAnimating={isStreaming}
      lineNumbers
      linkSafety={STREAMDOWN_LINK_SAFETY}
      mode={isStreaming ? "streaming" : "static"}
      parseIncompleteMarkdown={isStreaming}
      parseMarkdownIntoBlocksFn={isStreaming ? undefined : STATIC_PARSE_BLOCKS_NOOP}
      plugins={STREAMDOWN_PLUGINS}
      remarkPlugins={STREAMDOWN_REMARK_PLUGINS}
      urlTransform={urlTransform}
    >
      {content}
    </Streamdown>
  );
});
