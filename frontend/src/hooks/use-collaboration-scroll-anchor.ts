import type { Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef } from "react";

interface PendingScrollAnchor {
  kind: "caret" | "viewport";
  afterPos: number;
  beforeTop: number;
}

interface UseCollaborationScrollAnchorOptions {
  editor: Editor | null;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  enabled: boolean;
  isRemoteTransaction: (transaction: Transaction) => boolean;
}

function safeCoordsAtPos(editor: Editor, pos: number): { top: number; bottom: number } | null {
  try {
    const clamped = Math.max(0, Math.min(pos, editor.state.doc.content.size));
    const coords = editor.view.coordsAtPos(clamped);
    if (!Number.isFinite(coords.top) || !Number.isFinite(coords.bottom)) return null;
    return coords;
  } catch {
    return null;
  }
}

/**
 * Keeps the user's visible editing/reading position anchored when a remote
 * collaborative edit (e.g. from an Agent) inserts or deletes content above it,
 * including when a previously non-scrollable document becomes scrollable.
 */
export function useCollaborationScrollAnchor({
  editor,
  scrollContainerRef,
  enabled,
  isRemoteTransaction,
}: UseCollaborationScrollAnchorOptions) {
  const isRemoteTransactionRef = useRef(isRemoteTransaction);
  isRemoteTransactionRef.current = isRemoteTransaction;

  useEffect(() => {
    if (!editor || !enabled) return;

    let pendingAnchor: PendingScrollAnchor | null = null;

    const handleBeforeTransaction = ({
      transaction,
      nextState,
    }: {
      transaction: Transaction;
      nextState: Editor["state"];
    }) => {
      pendingAnchor = null;
      if (editor.isDestroyed || !transaction.docChanged) return;
      if (!isRemoteTransactionRef.current(transaction)) return;

      const container = scrollContainerRef.current;
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      if (containerRect.height <= 0) return;

      // Prefer anchoring to the user's caret whenever it is currently visible
      // inside the scroll viewport (even if focus briefly moved to the chat sidebar).
      const oldHead = editor.state.selection.head;
      const caretCoords = safeCoordsAtPos(editor, oldHead);
      if (
        caretCoords &&
        caretCoords.bottom >= containerRect.top &&
        caretCoords.top <= containerRect.bottom
      ) {
        pendingAnchor = {
          kind: "caret",
          afterPos: nextState.selection.head,
          beforeTop: caretCoords.top,
        };
        return;
      }

      // Otherwise anchor to visible content inside the viewport so scrolled reading
      // does not jump when content changes above the fold.
      const probeX = containerRect.left + containerRect.width / 2;
      const probeYs = [
        containerRect.top + Math.min(32, containerRect.height / 4),
        containerRect.top + containerRect.height / 2,
      ];
      for (const probeY of probeYs) {
        const hit = editor.view.posAtCoords({ left: probeX, top: probeY });
        if (!hit) continue;
        const anchorCoords = safeCoordsAtPos(editor, hit.pos);
        if (!anchorCoords) continue;
        const mappedPos = Math.max(
          0,
          Math.min(transaction.mapping.map(hit.pos, 1), nextState.doc.content.size),
        );
        pendingAnchor = {
          kind: "viewport",
          afterPos: mappedPos,
          beforeTop: anchorCoords.top,
        };
        return;
      }
    };

    const handleTransaction = () => {
      const anchor = pendingAnchor;
      pendingAnchor = null;
      if (!anchor || editor.isDestroyed) return;

      const container = scrollContainerRef.current;
      if (!container) return;

      const afterCoords = safeCoordsAtPos(editor, anchor.afterPos);
      if (!afterCoords) return;

      const deltaY = afterCoords.top - anchor.beforeTop;
      if (Math.abs(deltaY) >= 0.5) {
        container.scrollTop = Math.max(0, container.scrollTop + deltaY);
      }

      if (anchor.kind === "caret") {
        const containerRect = container.getBoundingClientRect();
        const finalCoords = safeCoordsAtPos(editor, anchor.afterPos);
        if (!finalCoords) return;
        if (finalCoords.bottom > containerRect.bottom) {
          container.scrollTop += finalCoords.bottom - containerRect.bottom + 16;
        } else if (finalCoords.top < containerRect.top) {
          container.scrollTop = Math.max(
            0,
            container.scrollTop - (containerRect.top - finalCoords.top + 16),
          );
        }
      }
    };

    editor.on("beforeTransaction", handleBeforeTransaction);
    editor.on("transaction", handleTransaction);
    return () => {
      pendingAnchor = null;
      editor.off("beforeTransaction", handleBeforeTransaction);
      editor.off("transaction", handleTransaction);
    };
  }, [editor, enabled, scrollContainerRef]);
}
