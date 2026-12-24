import { BOOK_EXTENSIONS } from "@/features/library/importFiles";

/**
 * Desktop-only picker shared by the reader's missing-file card and the shelf's
 * broken-link action. The dialog plugin is loaded on demand so the browser
 * build never pulls it in for a recovery action it cannot perform.
 */
export async function pickRelinkPath(): Promise<string | null> {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      title: "重新定位这本书的原文件",
      filters: [{ name: "书籍文件", extensions: [...BOOK_EXTENSIONS] }],
    });
    return typeof picked === "string" ? picked : null;
  } catch {
    return null;
  }
}

/** Directory for the reverse migration (library copy → in-place read). */
export async function pickOutLibraryDir(): Promise<string | null> {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "选择存放原文件的目录",
    });
    return typeof picked === "string" ? picked : null;
  } catch {
    return null;
  }
}
