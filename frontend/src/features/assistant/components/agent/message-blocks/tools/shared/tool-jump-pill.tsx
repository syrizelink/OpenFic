import { Tooltip } from "@radix-ui/themes";
import { ExternalLink } from "lucide-react";

import type { ToolJumpTarget } from "@/features/assistant/lib/tool-jump-target";
import i18n from "@/i18n";

import { joinClassNames } from "../../shared/message-shell-utils";
import { useToolJump } from "./tool-jump-context";

interface ToolJumpPillProps {
  target: ToolJumpTarget;
  label: string;
  className?: string;
}

export function ToolJumpPill({ target, label, className }: ToolJumpPillProps) {
  const onJump = useToolJump();
  if (!onJump) {
    return <span className={className}>{label}</span>;
  }

  return (
    <Tooltip
      content={
        <span className="agent-tool-jump-tooltip">
          <span>{i18n.t("assistant.tools.jumpToTarget", { title: label })}</span>
          <ExternalLink
            size={12}
            aria-hidden="true"
          />
        </span>
      }
    >
      <button
        type="button"
        className={joinClassNames("agent-tool-jump-pill", className)}
        data-jump-kind={target.kind}
        onClick={(event) => {
          event.stopPropagation();
          onJump(target);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.stopPropagation();
          }
        }}
      >
        <span className="agent-tool-jump-pill-label">{label}</span>
      </button>
    </Tooltip>
  );
}
