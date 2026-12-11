import { Box, Button, Flex, Text } from "@radix-ui/themes";
import { AlertCircle } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";

export interface CollaborationErrorOverlayProps {
  message: string;
  onReconnect: () => void;
  onDismiss?: () => void;
  dismissLabel?: string;
  onCloseTab?: () => void;
}

export function CollaborationErrorOverlay({
  message,
  onReconnect,
  onDismiss,
  dismissLabel,
  onCloseTab,
}: CollaborationErrorOverlayProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();

  return (
    <Flex
      className="chapter-editor-overlay"
      align="center"
      justify="center"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <Box className="chapter-editor-overlay-panel">
        <Flex
          align="center"
          gap="2"
        >
          <AlertCircle
            size={18}
            color="var(--red-10)"
            aria-hidden="true"
          />
          <Text
            id={titleId}
            size="4"
            weight="bold"
          >
            {t("writing.collaborationErrorTitle")}
          </Text>
        </Flex>
        <Box mt="2">
          <Text
            id={descriptionId}
            size="2"
            color="gray"
          >
            {message}
          </Text>
        </Box>
        <Flex
          gap="3"
          mt="4"
          justify="end"
        >
          {onDismiss ? (
            <Button
              variant="soft"
              color="gray"
              onClick={onDismiss}
            >
              {dismissLabel ?? t("writing.collaborationIgnore")}
            </Button>
          ) : onCloseTab ? (
            <Button
              variant="soft"
              color="gray"
              onClick={onCloseTab}
            >
              {t("common.close")}
            </Button>
          ) : null}
          <Button
            variant="solid"
            onClick={onReconnect}
          >
            {t("writing.collaborationReconnect")}
          </Button>
        </Flex>
      </Box>
    </Flex>
  );
}
