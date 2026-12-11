import { useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { demoEnabled, demoTimeline } from "@/lib/demo";
import { desktopQuery, ipc, isDesktopRuntime } from "@/lib/ipc";
import type { StoredTimeline_Serialize, Timeline_Serialize } from "@/types/ipc";

/**
 * One book's event timeline: what is stored, and the one call that writes it.
 *
 * The command returns the validated timeline rather than streaming text — a
 * timeline is JSON, and half an object is not something to show. The request id
 * still goes out so 停止 can reach `ai.cancel`, which is why the call is
 * cancellable even though nothing is being rendered while it runs.
 */
const demo = !isDesktopRuntime && demoEnabled();

export function useTimeline(bookId: string) {
  const queryClient = useQueryClient();
  const stored = useQuery({
    queryKey: ["ai", "timeline", bookId],
    queryFn: () =>
      demo
        ? Promise.resolve({ timeline: demoTimeline, stale: false })
        : desktopQuery<StoredTimeline_Serialize | null>(null, () => ipc.aiTimelineGet(bookId))(),
    staleTime: 10_000,
  });

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<string | null>(null);

  const generate = useCallback(
    async (refresh: boolean) => {
      if (running) return;
      const requestId = crypto.randomUUID();
      request.current = requestId;
      setRunning(true);
      setError(null);
      try {
        const timeline = await ipc.aiTimeline(requestId, bookId, refresh);
        queryClient.setQueryData<StoredTimeline_Serialize>(["ai", "timeline", bookId], {
          timeline,
          stale: false,
        });
      } catch (err) {
        setError(String(err));
      } finally {
        request.current = null;
        setRunning(false);
      }
    },
    [bookId, queryClient, running],
  );

  const cancel = useCallback(() => {
    const id = request.current;
    if (!id) return;
    // Best effort: the turn is already over, or the id was never registered.
    void ipc.aiCancel(id).catch(() => {});
  }, []);

  return {
    timeline: (stored.data?.timeline ?? null) as Timeline_Serialize | null,
    stale: stored.data?.stale ?? false,
    pending: stored.isPending,
    running,
    error,
    generate,
    cancel,
  };
}
