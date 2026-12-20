import { useEffect, type RefObject } from "react";

import { rectOf, useBookHandoff, type CoverBox, type CoverOrigin } from "@/stores/book-handoff";

/**
 * Keeps a flight's aim on the destination until the flight leaves.
 *
 * Polled rather than read once, because the far end is not laid out in the
 * same commit this element mounts in — and re-read until the flight is under
 * way, because the first frame the destination *can* be measured is not the
 * frame it stops moving in. Some of what moves it settles late: the library
 * arriving over IPC and the label line it turns on, a font swapping in, the 续读
 * card above the grid changing book as progress is written. A row's height then
 * moves every row below it, so the error grows down the list — a tile in the
 * last rows ends up tens of pixels from where its cover was aimed, and the
 * handoff snaps the cover onto it, reported as the flight "running down and then
 * up".
 *
 * The first reading does not wait for a frame, though — see the note on the
 * effect below. Reading *this* element is safe the moment the commit ends; what
 * the polling is for is the moving, not the first look.
 *
 * Updating before the flight leaves is free: the CSS transition has not started,
 * so there is no clock to restart. That is the whole difference between this and
 * the per-frame tracking this hook was cured of — a report *during* the flight
 * re-aimed the transition every frame and made the cover chase a scrolled tile
 * up out of the shelf and over the page header (reported, with a screenshot, as
 * the cover "running away upwards"). `launched` is the line between the two, and
 * it is read from the store inside the loop rather than from the hook's own
 * value, so the loop cannot land one report after the flight has left.
 *
 * ponytail: a scroll *during* a flight therefore lands the cover on the slot the
 * tile had when it left. Bounded and over in a few hundred ms. A true shared
 * element would have to be clipped by the scroller, which a `fixed` overlay
 * outside it cannot be.
 *
 * `visible` lets a caller refuse to be the landing pad at all — the shelf uses
 * it for a tile scrolled out of sight, so the flight dissolves rather than
 * aiming at something nobody can see.
 */
export function useLandingBox(
  id: string,
  ref: RefObject<HTMLElement | null>,
  side: "shelf" | "reader",
  visible?: (box: Omit<CoverBox, "radius">) => boolean,
  origin?: Exclude<CoverOrigin, null>,
) {
  const land = useBookHandoff((s) => s.land);
  // Only the receiving end reports: the end a flight is leaving from is not a
  // landing pad, and two writers would aim the same transition at two places.
  // The shelf has two covers for one book (续读 card and grid tile); `origin`
  // lets only the one the reader was opened from claim the flight home. A
  // flight from elsewhere (`null`) has no cover to prefer, so any pad may take
  // it — that is how 笔记 and the command palette keep their flights.
  const wanted = origin ?? null;
  const landing = useBookHandoff(
    (s) =>
      s.id === id &&
      s.side !== side &&
      (side !== "shelf" || s.origin === null || s.origin === wanted),
  );
  const launched = useBookHandoff((s) => s.launched);

  useEffect(() => {
    if (!landing || launched) return;
    let frame = 0;
    let disposed = false;
    let previous: Omit<CoverBox, "radius"> | null = null;
    const tick = () => {
      if (disposed) return;
      const element = ref.current;
      // The shelf stays mounted under every route; while it is hidden it is
      // `aria-hidden`, and its tiles must not compete with the page that really
      // is on screen for the same flight.
      //
      // The reader is the opposite case. ⌘F closes its dialog and navigates in
      // one gesture, and Radix keeps the incoming page `aria-hidden` for the
      // whole exit animation — measured past 600ms, far beyond the flight's
      // 200ms patience. Skipping the header there meant no landing box ever
      // arrived, so the cover dissolved over the prose instead of flying into
      // the reader. Its geometry is live and tracked until launch; only a shelf
      // tile needs the visibility gate.
      if (
        element &&
        (side === "reader" || !element.closest('[aria-hidden="true"]')) &&
        !useBookHandoff.getState().launched
      ) {
        const box = rectOf(element);
        if (!visible || visible(box)) {
          // Whole pixels: a page settling by fractions of a pixel has not moved,
          // and re-reporting those would restart the launcher's frame — which is
          // what it is waiting on to leave.
          const moved =
            previous === null ||
            Math.round(box.x) !== Math.round(previous.x) ||
            Math.round(box.y) !== Math.round(previous.y) ||
            Math.round(box.w) !== Math.round(previous.w) ||
            Math.round(box.h) !== Math.round(previous.h);
          if (moved) {
            previous = box;
            land(id, {
              ...box,
              // Read here rather than every frame: the flight wears the corner it
              // left with, so this is the only place a destination's corner is
              // wanted at all.
              radius: Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0,
            });
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };
    // The first reading does not wait for a frame.
    //
    // The launcher stops waiting for a destination after `DISSOLVE_AFTER` (200ms)
    // and leaves toward the dissolve box instead — up and 16% larger — so a first
    // reading that arrives later than that does not merely aim badly: the cover
    // lifts and fades where it should have flown home. A frame is not a fixed
    // amount of time, and the runner this app is tested on hands one out about
    // every 200ms, which is exactly how late that reading lands. Reading in this
    // task instead is early by a fraction of a frame on a laptop and measurably
    // early where it matters. The box is the same one the frame would have read:
    // layout is up to date the moment the commit ends, and this forces it.
    queueMicrotask(tick);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
    };
  }, [landing, launched, id, land, ref, visible, side]);
}
