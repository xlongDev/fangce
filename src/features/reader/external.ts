/** Opens an external link outside the reader: the system browser on desktop,
 *  a new tab in the browser build. A link the system refuses surfaces as a
 *  toast instead of failing silently. */
import { openUrl } from "@tauri-apps/plugin-opener";

import { isDesktopRuntime } from "@/lib/ipc";
import { showToast } from "@/stores/toasts";

export function openExternal(href: string) {
  if (isDesktopRuntime) {
    void openUrl(href).catch((err: unknown) => {
      showToast("error", `打不开这个链接：${err instanceof Error ? err.message : String(err)}`);
    });
  } else {
    window.open(href, "_blank", "noopener,noreferrer");
  }
}
