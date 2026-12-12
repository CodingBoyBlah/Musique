import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getSavedEpisodeIds, setEpisodeSaved } from "../api/podcasts";
import { useIsApple } from "./useProvider";
import { toast } from "../store/toast.store";
import { errMsg } from "../lib/err";

export const SAVED_EPISODES_KEY = ["library", "saved-episodes"] as const;

/* Your Episodes: which episodes are saved, and a toggle that answers at once
   (a failed write puts it back and says so). */
export function useSavedEpisodes() {
  const qc = useQueryClient();
  const isApple = useIsApple();
  const { data: ids = [] } = useQuery({
    queryKey: SAVED_EPISODES_KEY,
    queryFn: getSavedEpisodeIds,
    enabled: !isApple,
    staleTime: 2 * 60_000,
  });

  const toggle = useCallback(
    async (id: string) => {
      const current = qc.getQueryData<string[]>(SAVED_EPISODES_KEY) ?? [];
      const save = !current.includes(id);
      qc.setQueryData<string[]>(SAVED_EPISODES_KEY, save ? [id, ...current] : current.filter((x) => x !== id));
      try {
        await setEpisodeSaved(id, save);
        toast(save ? "Added to Your Episodes" : "Removed from Your Episodes");
      } catch (e) {
        qc.setQueryData(SAVED_EPISODES_KEY, current);
        toast.error(`Couldn't update Your Episodes: ${errMsg(e)}`);
      }
    },
    [qc],
  );

  return { ids, isSaved: (id: string) => ids.includes(id), toggle, enabled: !isApple };
}
