/**
 * Whether a search tag picker is open right now.
 *
 * The ⌘F shell is a Radix dialog: it hears Escape on the document in the
 * capture phase, before a picker inside it can react. The dialog asks this
 * first and stands down so Escape folds the picker instead of closing search.
 * A count rather than a flag keeps nested or repeated pickers honest.
 */
let openPickers = 0;

export function tagPickerOpen(): boolean {
  return openPickers > 0;
}

export function markTagPicker(open: boolean): void {
  openPickers += open ? 1 : -1;
}
