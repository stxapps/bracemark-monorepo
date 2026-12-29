// A full page reload, behind one seam: `location.reload` is `[LegacyUnforgeable]`,
// so jsdom can neither stub nor observe it, and the update pill's and the
// update-required banner's specs need to know WHETHER — and WHEN — the page reloads
// (components/update-pill.spec.tsx, components/update-required-banner.spec.tsx).
//
// `isReloadingPage` is for the close guard: this reload is ours, the new page sends what
// is waiting, and a person who answered the browser's question with "stay" would be left
// looking at a button that says it is reloading.
let reloading = false;
export const isReloadingPage = (): boolean => reloading;

export function reloadPage(): void {
  reloading = true;
  window.location.reload();
}
