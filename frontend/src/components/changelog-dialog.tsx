import { Badge, Button, Dialog, Flex, IconButton, ScrollArea, Text } from "@radix-ui/themes";
import { ExternalLink, Sparkles, X } from "lucide-react";
import { confetti, range, type Effect } from "party-js";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { openExternalLink } from "@/lib/desktop-appearance-bridge";

import { StreamingMarkdown } from "./streaming-markdown";

import "./changelog-dialog.css";

const FIRST_BURST_DELAY_MS = 120;
const SECOND_BURST_DELAY_MS = 380;
const THIRD_BURST_DELAY_MS = 680;

export interface ChangelogDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  changelog: ReleaseChangelogEntry;
}

function fireSideConfetti(
  heightRatio: number,
  count: [number, number],
  startVelocity: [number, number],
  spread: number,
): Effect[] {
  const originY = window.scrollY + window.innerHeight * heightRatio;
  const leftOrigin = { x: window.scrollX, y: originY };
  const rightOrigin = { x: window.scrollX + window.innerWidth, y: originY };

  const sharedOptions = {
    count: range(count[0], count[1]),
    spread,
    startVelocity: range(startVelocity[0], startVelocity[1]),
    size: range(7, 14),
    lifetime: range(2.8, 4.4),
  };

  return [
    confetti(leftOrigin, { ...sharedOptions, angle: 55 }),
    confetti(rightOrigin, { ...sharedOptions, angle: 125 }),
  ];
}

export function ChangelogDialog({ open, onOpenChange, changelog }: ChangelogDialogProps) {
  const { t } = useTranslation();

  useEffect(() => {
    if (!open) return;

    const effects: Effect[] = [];
    const timers: number[] = [];

    timers.push(
      window.setTimeout(() => {
        effects.push(...fireSideConfetti(0.62, [85, 110], [1000, 1600], 34));
      }, FIRST_BURST_DELAY_MS),
    );

    timers.push(
      window.setTimeout(() => {
        effects.push(...fireSideConfetti(0.78, [70, 95], [1150, 1700], 30));
      }, SECOND_BURST_DELAY_MS),
    );

    timers.push(
      window.setTimeout(() => {
        effects.push(...fireSideConfetti(0.48, [55, 75], [850, 1350], 36));
      }, THIRD_BURST_DELAY_MS),
    );

    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
      for (const effect of effects) {
        effect.end();
      }
    };
  }, [open]);

  const handleOpenCompare = () => {
    if (!changelog.compareUrl) return;
    openExternalLink(changelog.compareUrl);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={onOpenChange}
    >
      <Dialog.Content className="changelog-dialog-content">
        <div className="changelog-dialog-header">
          <div className="changelog-dialog-header-main">
            <span
              className="changelog-dialog-icon"
              aria-hidden="true"
            >
              <Sparkles size={20} />
            </span>
            <div className="changelog-dialog-heading">
              <div className="changelog-dialog-title-row">
                <Dialog.Title
                  className="changelog-dialog-title"
                  mb="0"
                  size="4"
                  trim="normal"
                >
                  {t("changelogDialog.title")}
                </Dialog.Title>
                <Badge
                  color="gray"
                  radius="full"
                  variant="soft"
                >
                  {t("changelogDialog.badge", { version: changelog.version })}
                </Badge>
              </div>
              <Dialog.Description
                className="changelog-dialog-description"
                size="2"
              >
                {changelog.date
                  ? t("changelogDialog.releasedOn", { date: changelog.date })
                  : t("changelogDialog.description", { version: changelog.version })}
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close>
            <IconButton
              aria-label={t("changelogDialog.close")}
              className="changelog-dialog-close"
              color="gray"
              size="2"
              type="button"
              variant="ghost"
            >
              <X size={16} />
            </IconButton>
          </Dialog.Close>
        </div>

        <ScrollArea
          className="changelog-dialog-scroll-area"
          scrollbars="vertical"
          type="auto"
        >
          <div className="changelog-dialog-body">
            <StreamingMarkdown
              className="changelog-dialog-markdown"
              content={changelog.markdown}
              isStreaming={false}
              showImageDownload={false}
            />
          </div>
        </ScrollArea>

        <Flex
          align="center"
          className="changelog-dialog-footer"
          justify="between"
        >
          {changelog.compareUrl ? (
            <button
              className="changelog-dialog-compare-link"
              onClick={handleOpenCompare}
              type="button"
            >
              <Text size="2">{t("changelogDialog.compareChanges")}</Text>
              <ExternalLink
                aria-hidden="true"
                size={13}
              />
            </button>
          ) : (
            <span />
          )}
          <Dialog.Close>
            <Button
              size="2"
              type="button"
            >
              {t("changelogDialog.confirm")}
            </Button>
          </Dialog.Close>
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}
