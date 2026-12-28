// Save bytes to the browser's downloads, by the one way every browser has.
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Deferred revoke: an immediate one can cancel a still-starting download in
  // some browsers; by then the browser holds its own reference.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
