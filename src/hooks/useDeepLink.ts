import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";

import { deepLinkRoute, filePathFromUrl, parseDeepLink } from "@/lib/deeplink";
import { isDesktopRuntime } from "@/lib/ipc";
import { useImportBooks } from "@/hooks/useLibrary";
import { batchNeedsPassword } from "@/features/library/pack";
import { showToast } from "@/stores/toasts";

/**
 * Follows what the operating system hands the app: `fangce://` links and
 * `file://` URLs from Finder's "Open With".
 *
 * Mounted once, inside the router, because both arrive from outside on
 * whichever route the reader happens to be on — and following either means
 * "open this book or highlight", so it navigates rather than pushing a page
 * onto whatever the reader was doing.
 *
 * Both arrivals are covered: the app already running (`onOpenUrl`) and the app
 * launched *by* the link or file, which is the usual case (`getCurrent`).
 */
export function useDeepLink() {
  const navigate = useNavigate();
  const { mutate: importPaths } = useImportBooks();
  const [lockedPaths, setLockedPaths] = useState<string[] | null>(null);

  const openPaths = useCallback(
    (paths: string[], password?: string) => {
      importPaths(
        { paths, password },
        {
          onSuccess: (outcomes) => {
            const opened = outcomes.find((outcome) => "id" in outcome);
            if (opened) navigate(`/reader?book=${opened.id}`);
            else {
              const failed = outcomes.find((outcome) => outcome.kind === "failed");
              if (failed && failed.kind === "failed") showToast("error", failed.message);
            }
          },
        },
      );
    },
    [navigate, importPaths],
  );

  const follow = useCallback(
    (urls: string[] | null) => {
      if (!urls) return;
      // The OS hands over a list to match macOS's own API; a link arrives
      // alone in practice, and the first one that parses is the one to open.
      const link = urls.map(parseDeepLink).find((parsed) => parsed !== null);
      if (link) navigate(deepLinkRoute(link));

      const paths = urls.map(filePathFromUrl).filter((path): path is string => path !== null);
      if (paths.length === 0) return;
      // The OS cannot supply a pack password; hold the paths for the shell's
      // password dialog instead of failing the import.
      if (batchNeedsPassword(paths)) {
        setLockedPaths(paths);
        return;
      }
      setLockedPaths(null);
      openPaths(paths);
    },
    [navigate, openPaths],
  );

  useEffect(() => {
    if (!isDesktopRuntime) return;
    let stop: (() => void) | null = null;
    let live = true;

    void (async () => {
      follow(await getCurrent());
      const unlisten = await onOpenUrl(follow);
      // Registering is a round trip, so the shell can be gone by the time it
      // lands. Assigning straight into `stop` would drop it on the floor and
      // leave the subscription live for good — this one mounts once per
      // window, so the leak would last the session. `useTauriEvent` closes
      // the same gap for the other listeners.
      if (live) stop = unlisten;
      else unlisten();
    })();

    return () => {
      live = false;
      stop?.();
    };
  }, [follow]);

  return {
    lockedPaths,
    cancelLocked: () => setLockedPaths(null),
    importLocked: (password: string) => {
      if (!lockedPaths) return;
      setLockedPaths(null);
      openPaths(lockedPaths, password);
    },
  };
}
