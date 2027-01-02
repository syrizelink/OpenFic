import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  createVolume,
  deleteVolume,
  fetchChapters,
  moveVolume,
  updateVolume,
} from "@/lib/api-client";
import type {
  VolumeCreate,
  VolumeTreeResponse,
  VolumeUpdate,
  VolumeWithChapters,
} from "@/lib/chapter.types";

export function useVolumeTree(projectId: string) {
  return useQuery({
    queryKey: ["volume-tree", projectId],
    queryFn: () => fetchChapters(projectId),
    enabled: !!projectId,
    staleTime: 5 * 60 * 1000,
  });
}

export function useCreateVolume(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: VolumeCreate) => createVolume(projectId, data),
    onSuccess: (createdVolume) => {
      const targetProjectId = createdVolume.projectId;
      const newVolume: VolumeWithChapters = {
        ...createdVolume,
        chapters: [],
        chapterCount: 0,
      };
      queryClient.setQueryData<VolumeTreeResponse>(["volume-tree", targetProjectId], (tree) => {
        if (!tree) return tree;
        if (tree.volumes.some((volume) => volume.id === newVolume.id)) return tree;
        return {
          ...tree,
          volumes: [...tree.volumes, newVolume].sort((a, b) => a.order - b.order),
        };
      });
      void queryClient.invalidateQueries({ queryKey: ["volume-tree", targetProjectId] });
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });
}

export function useUpdateVolume() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ volumeId, data }: { volumeId: string; data: VolumeUpdate }) =>
      updateVolume(volumeId, data),
    onSuccess: (volume) => {
      queryClient.invalidateQueries({ queryKey: ["volume-tree", volume.projectId] });
    },
  });
}

export function useDeleteVolume(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ volumeId, cascade = false }: { volumeId: string; cascade?: boolean }) =>
      deleteVolume(volumeId, cascade),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["volume-tree", projectId] });
      queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });
}

export function useMoveVolume(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ volumeId, newOrder }: { volumeId: string; newOrder: number }) =>
      moveVolume(volumeId, { newOrder }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["volume-tree", projectId] });
    },
  });
}
