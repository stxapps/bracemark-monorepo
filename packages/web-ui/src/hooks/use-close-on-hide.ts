import { useEffect } from 'react';

// Close a picker when a relock hides the editor it is open in (<Activity>, docs/locks.md,
// _a relock hides, and gives back_), so the unlock gives back the draft and not the popup.
//
// ⚠ For a popup that opens INSIDE another Radix layer (a dialog, a sheet, a modal popover).
// Radix ranks its layers by the order their effects ran. Opened by hand, the picker is
// last, so it is on top. Given back, both run in one commit, a child before its parent, and
// the picker lands UNDER its dialog: on screen, `pointer-events: none`, and Escape goes to
// the dialog.
//
// The cleanup is the hide. On a real unmount the update has nothing left to change.
export function useCloseOnHide(setOpen: (open: boolean) => void): void {
  useEffect(() => () => setOpen(false), [setOpen]);
}
