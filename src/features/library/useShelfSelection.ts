import { useCallback, useEffect, useMemo, useState } from "react";

import type { BookSummary } from "@/types/ipc";

interface ShelfSelectionOptions {
  /** The books currently on the shelf, in shelf order. */
  list: BookSummary[];
  /** Favourite flag for a batch of ids. */
  onFavorite: (ids: string[], favorite: boolean) => void;
  /** Delete a batch of ids. `deleteSources` opts into unlinking in-place originals. */
  onDelete: (ids: string[], deleteSources: boolean) => void;
  /** Open the label sheet for a batch. */
  onRequestTags: (books: BookSummary[]) => void;
  /** Take a batch back out of the bin. Only the bin passes this. */
  onRestore?: (ids: string[]) => void;
  /**
   * Selection is the shelf's only interaction.
   *
   * The bin has no "read this book" action to offer — the file is still there
   * but the book is not on the shelf — so a card that opened the reader would
   * be a card that lies. It also has no way out of the mode: leaving would
   * strand the reader on a grid where nothing responds.
   */
  /**
   * Whether the shelf is the page on screen.
   *
   * The persistent shelf stays mounted while another page is open, hidden by
   * opacity — but its batch bar is portalled to the shell's overlay host and
   * its Escape listener sits on `window`, so neither is hidden with it.
   * Inactive means no selection mode at all: the bar is not drawn and a click
   * on another page cannot silently clear the selection behind it.
   */
  active?: boolean;
  alwaysManaging?: boolean;
}

/**
 * Batch-manage mode for the shelf.
 *
 * Selection lives outside `BookCard` because the cards are windowed: only the
 * rows the viewport can reach are mounted, so a card cannot remember whether
 * it was picked — it would come back unselected on every scroll.
 */
export function useShelfSelection({
  list,
  onFavorite,
  onDelete,
  onRequestTags,
  onRestore,
  active = true,
  alwaysManaging = false,
}: ShelfSelectionOptions) {
  const [picking, setPicking] = useState(false);
  const managing = active && (alwaysManaging || picking);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);

  const exit = useCallback(() => {
    setPicking(false);
    setSelected(new Set());
    setDeleteOpen(false);
  }, []);

  /**
   * Escape leaves batch-manage mode.
   *
   * It has to be a key handler rather than a click target, because the shelf
   * is the mode's own selection surface and any layer that catches a click
   * "outside" catches clicks on the books too. A keyboard user still needs a
   * way out that is not the bar's 完成 button.
   *
   * Suppressed while the delete confirmation is up, so Escape there closes
   * the dialog rather than the mode behind it.
   */
  useEffect(() => {
    if (!managing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || deleteOpen) return;
      exit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [managing, deleteOpen, exit]);

  const toggle = (book: BookSummary) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(book.id)) next.delete(book.id);
      else next.add(book.id);
      return next;
    });

  // Both walk the whole shelf, and the shelf re-renders on every window slide.
  const allSelected = useMemo(
    () => list.length > 0 && list.every((b) => selected.has(b.id)),
    [list, selected],
  );
  const selectedBooks = useMemo(
    () => list.filter((book) => selected.has(book.id)),
    [list, selected],
  );
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(list.map((b) => b.id)));

  return {
    managing,
    begin: () => setPicking(true),
    exit,
    count: selected.size,
    selected,
    toggle,
    allSelected,
    toggleAll,
    /** Labels the whole selection: add to all, untick to remove from all. */
    requestTags: () => onRequestTags(list.filter((book) => selected.has(book.id))),
    /** The selection as book rows, for surfaces that need titles (the tag
     *  sheet, the batch guide). */
    selectedBooks,
    favorite: (favorite: boolean) => onFavorite([...selected], favorite),
    /** Back onto the shelf, and the selection goes with them: the rows they
     *  pointed at are no longer in this list. */
    restore: () => {
      onRestore?.([...selected]);
      setSelected(new Set());
    },
    deleteOpen,
    openDelete: () => setDeleteOpen(true),
    closeDelete: () => setDeleteOpen(false),
    confirmDelete: (deleteSources = false) => {
      onDelete([...selected], deleteSources);
      setSelected(new Set());
      setDeleteOpen(false);
    },
  };
}

export type ShelfSelection = ReturnType<typeof useShelfSelection>;
