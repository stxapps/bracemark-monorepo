import type { BookmarkConversion, BookmarkOutputFormat } from '@stxapps/shared';

import { convertInWorker } from './convert-in-worker';
import { WorkerStartError } from './worker-start-error';

// The worker, or the main thread when the worker cannot start: a page that freezes
// while it reads one file beats a tool that cannot open any. In-app browsers
// (Facebook's, Instagram's) append `?fbclid=…` to a worker's URL, after the fragment
// Turbopack keeps its config in, and the script then throws before it runs
// (vercel/next.js#99390); a CSP that refuses the script lands here too.
export async function convertFile(
  file: File,
  output: BookmarkOutputFormat,
  signal: AbortSignal,
): Promise<BookmarkConversion> {
  let answer;
  try {
    answer = await convertInWorker(file, output, signal);
  } catch (error) {
    if (!(error instanceof WorkerStartError) || signal.aborted) throw error;
    console.warn(`converter: the worker did not start, using the main thread: ${error.message}`);
    // Loaded only here: it brings the ZIP reader, which the worker otherwise carries.
    const { convertBookmarkFile } = await import('./convert-bookmark-file');
    answer = await convertBookmarkFile({ file, output });
  }
  if (!answer.ok) throw new Error(answer.message);
  return answer.conversion;
}
