import * as DndKitCore from "@dnd-kit/core";
import {
  DndContext,
  DragOverlay,
  useSensor,
  useSensors,
  useDroppable,
  pointerWithin,
  type DragEndEvent,
  type DragStartEvent,
  type CollisionDetection,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { Flex, Text } from "@radix-ui/themes";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@/components";
import type { NoteTreeResponse, NoteCategoryItem, NoteListItem } from "@/lib/note.types";

import { useNotesStore } from "../store/use-notes-store";
import { NoteTreeDragOverlay, NoteTreeItem, type NoteTreeItemData } from "./note-tree-item";

import "./note-tree.css";

const ROOT_DROP_ID = "note-tree-root";
const ROOT_ANCESTOR_IDS: string[] = [];
const EXPAND_DURATION_MS = 180;
const COLLAPSE_DURATION_MS = 150;
const ANIMATION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const FALLBACK_MAX_ANIMATION_HEIGHT = 480;
const AUTO_EXPAND_HOVER_MS = 1000;

export interface NoteTreeScrollRequest {
  key: number;
  type: "category" | "note";
  id: string;
}

interface NoteTreeProps {
  data: NoteTreeResponse | undefined;
  scrollRequest?: NoteTreeScrollRequest | null;
  onNoteSelect: (noteId: string, title: string) => void;
  onCategorySelect: (categoryId: string) => void;
  currentNoteId: string | null;
  selectedCategoryId: string | null;
  renamingId: string | null;
  onRenameConfirm: (id: string, type: "category" | "note", newTitle: string) => void;
  onRenameCancel: () => void;
  onContextMenu: (
    id: string,
    type: "category" | "note",
    position: { x: number; y: number },
    title: string,
  ) => void;
  onMove: (
    itemId: string,
    kind: "category" | "note",
    targetCategoryId: string | null,
  ) => Promise<void>;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function getMaxAnimationHeight(element: HTMLElement): number {
  const scroller = element.closest<HTMLElement>("[data-note-tree-scroller]");
  if (!scroller) return FALLBACK_MAX_ANIMATION_HEIGHT;

  const scrollerRect = scroller.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const visibleBelow = scrollerRect.bottom - elementRect.top;
  if (visibleBelow <= 0) {
    return Math.max(scroller.clientHeight, FALLBACK_MAX_ANIMATION_HEIGHT);
  }
  return Math.ceil(visibleBelow + 24);
}

function getCurrentOpacity(element: HTMLElement, fallback: number): number {
  const parsed = Number.parseFloat(window.getComputedStyle(element).opacity);
  return Number.isFinite(parsed) ? parsed : fallback;
}

interface CollapsibleNoteChildrenProps {
  isExpanded: boolean;
  children: React.ReactNode;
}

function CollapsibleNoteChildren({ isExpanded, children }: CollapsibleNoteChildrenProps) {
  const [shouldRender, setShouldRender] = useState(isExpanded);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const prevExpandedRef = useRef(isExpanded);
  const pendingActionRef = useRef<"expand" | "collapse" | null>(null);

  const cancelAnimation = useCallback(() => {
    const animation = animationRef.current;
    if (!animation) return;
    animation.onfinish = null;
    animation.cancel();
    animationRef.current = null;
  }, []);

  useEffect(() => () => cancelAnimation(), [cancelAnimation]);

  useLayoutEffect(() => {
    const prevExpanded = prevExpandedRef.current;
    const expandedChanged = prevExpanded !== isExpanded;
    if (expandedChanged) {
      prevExpandedRef.current = isExpanded;
    }

    if (expandedChanged && isExpanded) {
      if (!shouldRender) {
        pendingActionRef.current = "expand";
        setShouldRender(true);
        return;
      }
      pendingActionRef.current = "expand";
    } else if (expandedChanged && !isExpanded) {
      pendingActionRef.current = "collapse";
    }

    const action = pendingActionRef.current;
    if (!action) return;

    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    pendingActionRef.current = null;

    const wasAnimating = animationRef.current !== null;
    const currentHeight = wasAnimating ? wrapper.getBoundingClientRect().height : null;
    const currentOpacity = wasAnimating
      ? getCurrentOpacity(wrapper, action === "expand" ? 0 : 1)
      : action === "expand"
        ? 0
        : 1;

    cancelAnimation();

    if (prefersReducedMotion() || typeof wrapper.animate !== "function") {
      wrapper.classList.remove("note-tree-children--animating");
      delete wrapper.dataset.collapsing;
      wrapper.removeAttribute("aria-hidden");
      wrapper.style.height = "";
      wrapper.style.opacity = "";
      if (action === "collapse") {
        setShouldRender(false);
      }
      return;
    }

    if (action === "expand") {
      delete wrapper.dataset.collapsing;
      wrapper.removeAttribute("aria-hidden");
      wrapper.style.height = "";
      wrapper.style.opacity = "";

      const fullHeight = wrapper.scrollHeight;
      if (fullHeight <= 0) {
        wrapper.classList.remove("note-tree-children--animating");
        return;
      }

      const startHeight = currentHeight ?? 0;
      const targetHeight = Math.min(fullHeight, getMaxAnimationHeight(wrapper));
      if (Math.abs(targetHeight - startHeight) < 0.5) {
        wrapper.classList.remove("note-tree-children--animating");
        return;
      }

      wrapper.classList.add("note-tree-children--animating");
      const animation = wrapper.animate(
        [
          { height: `${startHeight}px`, opacity: currentOpacity },
          { height: `${targetHeight}px`, opacity: 1 },
        ],
        {
          duration: EXPAND_DURATION_MS,
          easing: ANIMATION_EASING,
        },
      );
      animationRef.current = animation;
      animation.onfinish = () => {
        if (animationRef.current !== animation) return;
        animationRef.current = null;
        wrapper.classList.remove("note-tree-children--animating");
      };
      return;
    }

    const rawStartHeight = currentHeight ?? wrapper.scrollHeight;
    const startHeight =
      currentHeight !== null
        ? rawStartHeight
        : Math.min(rawStartHeight, getMaxAnimationHeight(wrapper));

    if (startHeight <= 0.5) {
      wrapper.classList.remove("note-tree-children--animating");
      delete wrapper.dataset.collapsing;
      wrapper.removeAttribute("aria-hidden");
      wrapper.style.height = "";
      wrapper.style.opacity = "";
      setShouldRender(false);
      return;
    }

    wrapper.dataset.collapsing = "true";
    wrapper.setAttribute("aria-hidden", "true");
    wrapper.classList.add("note-tree-children--animating");
    wrapper.style.height = "0px";
    wrapper.style.opacity = "0";

    const animation = wrapper.animate(
      [
        { height: `${startHeight}px`, opacity: currentOpacity },
        { height: "0px", opacity: 0 },
      ],
      {
        duration: COLLAPSE_DURATION_MS,
        easing: ANIMATION_EASING,
      },
    );
    animationRef.current = animation;
    animation.onfinish = () => {
      if (animationRef.current !== animation) return;
      animationRef.current = null;
      wrapper.classList.remove("note-tree-children--animating");
      setShouldRender(false);
    };
  }, [isExpanded, shouldRender, cancelAnimation]);

  if (!shouldRender) return null;

  return (
    <div
      ref={wrapperRef}
      className="note-tree-children"
    >
      {children}
    </div>
  );
}

interface ActiveDragItem {
  kind: "category" | "note";
  id: string;
  title: string;
  isLocked?: boolean;
  isHidden?: boolean;
}

interface NoteNodeSharedProps {
  currentNoteId: string | null;
  selectedCategoryId: string | null;
  renamingId: string | null;
  activeAncestorCategoryIds: Set<string>;
  activeDrag: ActiveDragItem | null;
  onSelect: (id: string, type: "category" | "note") => void;
  onExpand: (id: string) => void;
  onContextMenu: (
    id: string,
    type: "category" | "note",
    position: { x: number; y: number },
    title: string,
  ) => void;
  onRenameConfirm: (id: string, type: "category" | "note", newTitle: string) => void;
  onRenameCancel: () => void;
}

interface NoteLeafNodeProps extends NoteNodeSharedProps {
  note: NoteListItem;
  parentId: string | null;
  depth: number;
  ancestorCategoryIds: string[];
}

const NoteLeafNode = memo(function NoteLeafNode({
  note,
  parentId,
  depth,
  ancestorCategoryIds,
  currentNoteId,
  renamingId,
  activeAncestorCategoryIds,
  onSelect,
  onExpand,
  onContextMenu,
  onRenameConfirm,
  onRenameCancel,
}: NoteLeafNodeProps) {
  const itemData = useMemo<NoteTreeItemData>(
    () => ({
      type: "note",
      id: note.id,
      title: note.title,
      parentId,
      depth,
      isLocked: note.isLocked,
      isHidden: note.isHidden,
      ancestorCategoryIds,
    }),
    [note.id, note.title, note.isLocked, note.isHidden, parentId, depth, ancestorCategoryIds],
  );

  return (
    <NoteTreeItem
      data={itemData}
      isActive={note.id === currentNoteId}
      isRenaming={renamingId === `note:${note.id}`}
      activeAncestorCategoryIds={activeAncestorCategoryIds}
      onSelect={onSelect}
      onExpand={onExpand}
      onContextMenu={onContextMenu}
      onRenameConfirm={onRenameConfirm}
      onRenameCancel={onRenameCancel}
    />
  );
});

interface NoteCategoryBranchProps extends NoteNodeSharedProps {
  category: NoteCategoryItem;
  depth: number;
  ancestorCategoryIds: string[];
}

const NoteCategoryBranch = memo(function NoteCategoryBranch({
  category,
  depth,
  ancestorCategoryIds,
  currentNoteId,
  selectedCategoryId,
  renamingId,
  activeAncestorCategoryIds,
  activeDrag,
  onSelect,
  onExpand,
  onContextMenu,
  onRenameConfirm,
  onRenameCancel,
}: NoteCategoryBranchProps) {
  const isExpanded = useNotesStore(
    useCallback((s) => s.expandedNoteCategoryIds.has(category.id), [category.id]),
  );
  const { setNodeRef: setDropNodeRef, isOver } = useDroppable({
    id: `category:${category.id}:drop`,
    data: {
      itemType: "category",
      itemId: category.id,
      depth,
    },
  });
  const childCount = category.categories.length + category.notes.length;
  const hasChildren = childCount > 0;
  const isSelfOrDescendant =
    activeDrag?.kind === "category" &&
    (activeDrag.id === category.id || ancestorCategoryIds.includes(activeDrag.id));
  const isDropOver =
    isOver &&
    activeDrag !== null &&
    !isSelfOrDescendant &&
    canAcceptDrop(activeDrag.kind, "category", depth);

  useEffect(() => {
    if (!isDropOver || isExpanded || !hasChildren) return;

    const timer = window.setTimeout(() => {
      useNotesStore.getState().setNoteCategoryExpanded(category.id, true);
    }, AUTO_EXPAND_HOVER_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isDropOver, isExpanded, hasChildren, category.id]);

  const itemData = useMemo<NoteTreeItemData>(
    () => ({
      type: "category",
      id: category.id,
      title: category.title,
      parentId: category.parentId,
      depth,
      isExpanded,
      childCount,
      ancestorCategoryIds,
    }),
    [
      category.id,
      category.title,
      category.parentId,
      depth,
      isExpanded,
      childCount,
      ancestorCategoryIds,
    ],
  );

  const childAncestorIds = useMemo(
    () => [...ancestorCategoryIds, category.id],
    [ancestorCategoryIds, category.id],
  );

  return (
    <div
      ref={setDropNodeRef}
      className="note-tree-branch"
      data-drop-over={isDropOver ? "true" : undefined}
    >
      <NoteTreeItem
        data={itemData}
        isActive={category.id === selectedCategoryId}
        isRenaming={renamingId === `category:${category.id}`}
        activeAncestorCategoryIds={activeAncestorCategoryIds}
        onSelect={onSelect}
        onExpand={onExpand}
        onContextMenu={onContextMenu}
        onRenameConfirm={onRenameConfirm}
        onRenameCancel={onRenameCancel}
      />
      {hasChildren && (
        <CollapsibleNoteChildren isExpanded={isExpanded}>
          {category.categories.map((childCategory) => (
            <NoteCategoryBranch
              key={childCategory.id}
              category={childCategory}
              depth={depth + 1}
              ancestorCategoryIds={childAncestorIds}
              currentNoteId={currentNoteId}
              selectedCategoryId={selectedCategoryId}
              renamingId={renamingId}
              activeAncestorCategoryIds={activeAncestorCategoryIds}
              activeDrag={activeDrag}
              onSelect={onSelect}
              onExpand={onExpand}
              onContextMenu={onContextMenu}
              onRenameConfirm={onRenameConfirm}
              onRenameCancel={onRenameCancel}
            />
          ))}
          {category.notes.map((note) => (
            <NoteLeafNode
              key={note.id}
              note={note}
              parentId={category.id}
              depth={depth + 1}
              ancestorCategoryIds={childAncestorIds}
              currentNoteId={currentNoteId}
              selectedCategoryId={selectedCategoryId}
              renamingId={renamingId}
              activeAncestorCategoryIds={activeAncestorCategoryIds}
              activeDrag={activeDrag}
              onSelect={onSelect}
              onExpand={onExpand}
              onContextMenu={onContextMenu}
              onRenameConfirm={onRenameConfirm}
              onRenameCancel={onRenameCancel}
            />
          ))}
        </CollapsibleNoteChildren>
      )}
    </div>
  );
});

function buildCategoryParentMap(categories: NoteCategoryItem[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  const walk = (cats: NoteCategoryItem[]) => {
    for (const cat of cats) {
      map.set(cat.id, cat.parentId);
      walk(cat.categories);
    }
  };
  walk(categories);
  return map;
}

function findNoteCategoryId(data: NoteTreeResponse, noteId: string): string | null {
  const walk = (cats: NoteCategoryItem[]): string | null => {
    for (const cat of cats) {
      const found = cat.notes.find((n) => n.id === noteId);
      if (found) return found.categoryId;
      const nested = walk(cat.categories);
      if (nested !== null) return nested;
    }
    return null;
  };
  const fromCategory = walk(data.categories);
  if (fromCategory !== null) return fromCategory;
  return data.rootNotes.find((n) => n.id === noteId)?.categoryId ?? null;
}

function computeActiveAncestorIds(data: NoteTreeResponse, noteId: string | null): Set<string> {
  if (!noteId) return new Set();
  const categoryId = findNoteCategoryId(data, noteId);
  if (!categoryId) return new Set();

  const parentMap = buildCategoryParentMap(data.categories);
  const chain = new Set<string>();
  let current: string | null = categoryId;
  while (current) {
    chain.add(current);
    current = parentMap.get(current) ?? null;
  }
  return chain;
}

function canAcceptDrop(
  sourceType: "category" | "note",
  targetType: "category" | "droppable_root",
  targetDepth: number,
): boolean {
  if (sourceType === "note" && targetType === "category" && targetDepth >= 2) {
    return false;
  }

  if (sourceType === "category" && targetType === "category" && targetDepth >= 1) {
    return false;
  }

  return true;
}

function isDescendantOf(
  categories: NoteCategoryItem[],
  parentId: string,
  targetId: string,
): boolean {
  for (const cat of categories) {
    if (cat.id === targetId) {
      if (parentId === cat.id) return true;
      return isDescendantOf(cat.categories, parentId, targetId);
    }
    if (isDescendantOf(cat.categories, parentId, targetId)) return true;
  }
  return false;
}

function createCollisionDetection(): CollisionDetection {
  return (args) => {
    const collisions = pointerWithin(args);
    if (collisions.length <= 1) return collisions;

    const sourceType = (args.active.data.current as { itemType?: "category" | "note" } | undefined)
      ?.itemType;

    const nonRoot = collisions
      .filter((c) => {
        if (c.id === ROOT_DROP_ID) return false;
        if (!sourceType) return true;
        const targetData = c.data?.droppableContainer?.data?.current as
          | { itemType?: string; depth?: number }
          | undefined;
        if (targetData?.itemType === "category") {
          return canAcceptDrop(sourceType, "category", targetData.depth ?? -1);
        }
        return true;
      })
      .sort((a, b) => {
        const depthA =
          (a.data?.droppableContainer?.data?.current as { depth?: number } | undefined)?.depth ??
          -1;
        const depthB =
          (b.data?.droppableContainer?.data?.current as { depth?: number } | undefined)?.depth ??
          -1;
        return depthB - depthA;
      });
    if (nonRoot.length > 0) return [nonRoot[0]];
    return collisions.filter((c) => c.id === ROOT_DROP_ID);
  };
}

function RootDropArea({
  children,
  isDragging,
  scrollerRef,
}: {
  children: React.ReactNode;
  isDragging: boolean;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: ROOT_DROP_ID });
  const setCombinedRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node;
      setNodeRef(node);
    },
    [scrollerRef, setNodeRef],
  );

  return (
    <div
      ref={setCombinedRef}
      data-note-tree-scroller=""
      data-note-tree-dragging={isDragging ? "true" : undefined}
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        overflowX: "hidden",
        paddingInline: "var(--space-2)",
        boxShadow: isOver ? "inset 0 0 0 1px var(--accent-a5)" : undefined,
        borderRadius: 6,
      }}
    >
      {children}
    </div>
  );
}

export function NoteTree({
  data,
  scrollRequest = null,
  onNoteSelect,
  onCategorySelect,
  currentNoteId,
  selectedCategoryId,
  renamingId,
  onRenameConfirm,
  onRenameCancel,
  onContextMenu,
  onMove,
}: NoteTreeProps) {
  const { t } = useTranslation();
  const toggleExpanded = useNotesStore((s) => s.toggleNoteCategoryExpanded);
  const [activeDrag, setActiveDrag] = useState<ActiveDragItem | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const handledScrollKeyRef = useRef<number | null>(null);

  useEffect(() => {
    if (!scrollRequest || !data) return;
    if (handledScrollKeyRef.current === scrollRequest.key) return;

    const scroller = scrollerRef.current;
    if (!scroller) return;

    const targetKey = `${scrollRequest.type}:${scrollRequest.id}`;
    let cancelled = false;
    let observer: MutationObserver | null = null;

    const tryScrollToTarget = (): boolean => {
      if (cancelled || handledScrollKeyRef.current === scrollRequest.key) return true;
      const target = scroller.querySelector<HTMLElement>(`[data-note-tree-key="${targetKey}"]`);
      if (!target) return false;

      observer?.disconnect();
      observer = null;

      const animations: Animation[] = [];
      let current: HTMLElement | null = target.parentElement;
      while (current && current !== scroller) {
        if (current.classList.contains("note-tree-children--animating")) {
          animations.push(...current.getAnimations());
        }
        current = current.parentElement;
      }

      const scrollToTarget = () => {
        if (cancelled || !target.isConnected) return;
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
        handledScrollKeyRef.current = scrollRequest.key;
      };

      if (animations.length > 0) {
        void Promise.allSettled(animations.map((animation) => animation.finished)).then(
          scrollToTarget,
        );
      } else {
        scrollToTarget();
      }
      return true;
    };

    if (!tryScrollToTarget()) {
      observer = new MutationObserver(() => {
        tryScrollToTarget();
      });
      observer.observe(scroller, { childList: true, subtree: true });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [scrollRequest, data]);

  const sensors = useSensors(
    useSensor(DndKitCore.MouseSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(DndKitCore.TouchSensor, {
      activationConstraint: { delay: 280, tolerance: 8 },
    }),
  );

  const collisionDetection = useMemo(() => createCollisionDetection(), []);

  const handleSelect = useCallback(
    (id: string, itemType: "category" | "note") => {
      if (itemType === "note") {
        const noteData =
          data?.rootNotes.find((n) => n.id === id) ||
          findNoteInCategories(data?.categories ?? [], id);
        onNoteSelect(id, noteData?.title ?? "");
      } else {
        onCategorySelect(id);
      }
    },
    [data, onNoteSelect, onCategorySelect],
  );

  const handleExpand = useCallback(
    (id: string) => {
      toggleExpanded(id);
    },
    [toggleExpanded],
  );

  const activeAncestorCategoryIds = useMemo(
    () => (data ? computeActiveAncestorIds(data, currentNoteId) : new Set<string>()),
    [data, currentNoteId],
  );

  const isEmpty = !!data && data.categories.length === 0 && data.rootNotes.length === 0;

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const activeData = event.active.data.current as
        | { itemType?: string; itemId?: string }
        | undefined;
      if (!activeData?.itemType || !activeData.itemId) return;

      const kind = activeData.itemType as "category" | "note";
      const id = activeData.itemId;
      if (kind === "note") {
        const note =
          data?.rootNotes.find((n) => n.id === id) ??
          findNoteInCategories(data?.categories ?? [], id);
        setActiveDrag({
          kind,
          id,
          title: note?.title ?? "",
          isLocked: note?.isLocked,
          isHidden: note?.isHidden,
        });
        return;
      }

      const category = findCategoryInTree(data?.categories ?? [], id);
      setActiveDrag({
        kind,
        id,
        title: category?.title ?? "",
      });
    },
    [data],
  );

  const handleDragCancel = useCallback(() => {
    setActiveDrag(null);
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveDrag(null);
      const { active, over } = event;
      if (!over) return;

      const activeData = active.data.current as
        | {
            itemType: string;
            itemId: string;
            depth: number;
            parentId?: string | null;
          }
        | undefined;
      const overData = over.data.current as
        | { itemType?: string; itemId?: string; depth?: number }
        | undefined;

      if (!activeData) return;

      const sourceKind = activeData.itemType as "category" | "note";
      const sourceId = activeData.itemId;

      let targetCategoryId: string | null = null;

      if (over.id === ROOT_DROP_ID) {
        targetCategoryId = null;
        if (!canAcceptDrop(sourceKind, "droppable_root", 0)) {
          toast.error(t("writing.categoryDepthExceeded"));
          return;
        }
      } else if (overData?.itemType === "category") {
        if (sourceKind === "category" && overData.itemId === sourceId) {
          return;
        }
        targetCategoryId = overData.itemId!;
        const targetDepth = overData.depth ?? 0;

        if (
          sourceKind === "category" &&
          data?.categories &&
          isDescendantOf(data.categories, sourceId, targetCategoryId)
        ) {
          toast.error(t("writing.cannotMoveIntoDescendant"));
          return;
        }

        if (!canAcceptDrop(sourceKind, "category", targetDepth)) {
          toast.error(t("writing.categoryDepthExceeded"));
          return;
        }
      } else {
        return;
      }

      if ((activeData.parentId ?? null) === targetCategoryId) {
        return;
      }

      onMove(sourceId, sourceKind, targetCategoryId).catch(() => {
        // error handled by mutation
      });
    },
    [onMove, t, data],
  );

  if (!data) return null;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragCancel={handleDragCancel}
      onDragEnd={handleDragEnd}
      modifiers={[restrictToVerticalAxis]}
      autoScroll={{ layoutShiftCompensation: false }}
    >
      <RootDropArea
        isDragging={activeDrag !== null}
        scrollerRef={scrollerRef}
      >
        {isEmpty ? (
          <Flex
            align="center"
            justify="center"
            p="6"
            style={{ minHeight: "100%" }}
          >
            <Text
              size="2"
              color="gray"
              align="center"
            >
              {t("writing.emptyNotes")}
            </Text>
          </Flex>
        ) : (
          <>
            {data.categories.map((category) => (
              <NoteCategoryBranch
                key={category.id}
                category={category}
                depth={0}
                ancestorCategoryIds={ROOT_ANCESTOR_IDS}
                currentNoteId={currentNoteId}
                selectedCategoryId={selectedCategoryId}
                renamingId={renamingId}
                activeAncestorCategoryIds={activeAncestorCategoryIds}
                activeDrag={activeDrag}
                onSelect={handleSelect}
                onExpand={handleExpand}
                onContextMenu={onContextMenu}
                onRenameConfirm={onRenameConfirm}
                onRenameCancel={onRenameCancel}
              />
            ))}
            {data.rootNotes.map((note) => (
              <NoteLeafNode
                key={note.id}
                note={note}
                parentId={null}
                depth={0}
                ancestorCategoryIds={ROOT_ANCESTOR_IDS}
                currentNoteId={currentNoteId}
                selectedCategoryId={selectedCategoryId}
                renamingId={renamingId}
                activeAncestorCategoryIds={activeAncestorCategoryIds}
                activeDrag={activeDrag}
                onSelect={handleSelect}
                onExpand={handleExpand}
                onContextMenu={onContextMenu}
                onRenameConfirm={onRenameConfirm}
                onRenameCancel={onRenameCancel}
              />
            ))}
          </>
        )}
      </RootDropArea>
      <DragOverlay
        dropAnimation={null}
        zIndex={10}
      >
        {activeDrag ? (
          <NoteTreeDragOverlay
            type={activeDrag.kind}
            title={activeDrag.title}
            isLocked={activeDrag.isLocked}
            isHidden={activeDrag.isHidden}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

function findNoteInCategories(
  categories: NoteCategoryItem[],
  noteId: string,
): NoteListItem | undefined {
  for (const cat of categories) {
    const found = cat.notes.find((n) => n.id === noteId);
    if (found) return found;
    const nested = findNoteInCategories(cat.categories, noteId);
    if (nested) return nested;
  }
  return undefined;
}

function findCategoryInTree(
  categories: NoteCategoryItem[],
  categoryId: string,
): NoteCategoryItem | undefined {
  for (const cat of categories) {
    if (cat.id === categoryId) return cat;
    const nested = findCategoryInTree(cat.categories, categoryId);
    if (nested) return nested;
  }
  return undefined;
}
