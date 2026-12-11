import {
  clearAllPendingCollaborationEdits,
  hasPendingCollaborationEdits,
  useDocumentCollaboration,
  type DocumentCollaboration,
} from "@/hooks/use-document-collaboration";

export type ChapterCollaboration = DocumentCollaboration;
export { clearAllPendingCollaborationEdits, hasPendingCollaborationEdits };

export function useChapterCollaboration(chapterId: string) {
  return useDocumentCollaboration("chapter", chapterId);
}
