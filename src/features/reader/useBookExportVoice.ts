import { useQueries, useQuery, type QueryClient } from "@tanstack/react-query";

import { desktopQuery, ipc } from "@/lib/ipc";

/**
 * The voice a book was last exported with. It lives in the library database,
 * not in the run store: the answer has to survive a restart, while `lastExport`
 * only keeps this session's completed folder around.
 */
export const bookExportVoiceKey = (bookId: string) => ["ttsExportVoice", bookId] as const;

/** `null` for a book that has never been exported (or a browser build). */
export function useBookExportVoice(bookId: string): string | null {
  const { data } = useQuery({
    queryKey: bookExportVoiceKey(bookId),
    queryFn: desktopQuery<string | null>(null, () => ipc.ttsExportVoice(bookId)),
    enabled: bookId.length > 0,
  });
  return typeof data === "string" && data.length > 0 ? data : null;
}

/** Every picked book's voice in one lookup, for the shelf's batch dialog. */
export function useBookExportVoices(bookIds: readonly string[]): Map<string, string> {
  const results = useQueries({
    queries: bookIds.map((id) => ({
      queryKey: bookExportVoiceKey(id),
      queryFn: desktopQuery<string | null>(null, () => ipc.ttsExportVoice(id)),
      enabled: id.length > 0,
    })),
  });
  const voices = new Map<string, string>();
  results.forEach((result, index) => {
    const id = bookIds[index];
    const voice = result.data;
    if (id !== undefined && typeof voice === "string" && voice.length > 0) voices.set(id, voice);
  });
  return voices;
}

/**
 * Rust writes the voice when the export command is submitted. Update the cache
 * at the same moment so an immediate retry shows what was actually chosen,
 * without waiting for a round trip that might read before the write commits.
 */
export function rememberBookExportVoice(client: QueryClient, bookId: string, voice: string): void {
  client.setQueryData(bookExportVoiceKey(bookId), voice);
}
