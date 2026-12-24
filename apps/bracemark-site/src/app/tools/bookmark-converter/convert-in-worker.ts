import type { BookmarkOutputFormat } from '@stxapps/shared';

import type { ConversionMessage, ConversionRequest } from './convert-bookmark-file';
import { WorkerStartError } from './worker-start-error';

// One conversion in a dedicated worker, ended by its answer, `signal` or a minute.
export function convertInWorker(
  file: File,
  output: BookmarkOutputFormat,
  signal: AbortSignal,
): Promise<ConversionMessage> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./bookmark-converter.worker.ts', import.meta.url), {
      type: 'module',
    });
    const finish = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      worker.terminate();
    };
    const cancel = () => {
      finish();
      reject(new Error('Conversion canceled.'));
    };
    const timeout = window.setTimeout(() => {
      finish();
      reject(new Error('This file took too long to check. Split the export and try again.'));
    }, 60_000);
    signal.addEventListener('abort', cancel, { once: true });
    worker.onmessage = (event: MessageEvent<ConversionMessage>) => {
      finish();
      resolve(event.data);
    };
    // The worker answers every failure of its own work with a message, so an `error`
    // event means its script never ran.
    worker.onerror = (event) => {
      finish();
      reject(new WorkerStartError(event.message || 'the worker script did not load'));
    };
    worker.onmessageerror = () => {
      finish();
      reject(new Error('Could not check this file. Please try again.'));
    };
    try {
      worker.postMessage({ file, output } satisfies ConversionRequest);
    } catch {
      finish();
      reject(new Error('Could not read this file. Please try again.'));
    }
  });
}
