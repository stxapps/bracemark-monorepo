/** @jest-environment node */
// Which thread a conversion runs on. `convertInWorker` is mocked for the reason
// web-crypto's argon2.spec.ts gives: its `import.meta.url` does not load under jest.
import { BOOKMARK_CONVERTER_MAX_BYTES, convertBookmarkFiles } from '@stxapps/shared';

import { convertFile } from './convert-file';
import { WorkerStartError } from './worker-start-error';

const mockConvertInWorker = jest.fn();
jest.mock('./convert-in-worker', () => ({
  convertInWorker: (...args: unknown[]) => mockConvertInWorker(...args),
}));

const text = 'url,title\nhttps://example.com/a,First';
const file = new File([text], 'bookmarks.csv');
const conversion = convertBookmarkFiles([{ name: 'bookmarks.csv', text }], 'html');
const signal = () => new AbortController().signal;

let warn: jest.SpyInstance;
beforeEach(() => {
  mockConvertInWorker.mockReset();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

it('answers from the worker, without the main thread', async () => {
  mockConvertInWorker.mockResolvedValue({ ok: true, conversion });

  expect(await convertFile(file, 'html', signal())).toBe(conversion);
  expect(warn).not.toHaveBeenCalled();
});

it('converts on the main thread when the worker cannot start, and says so', async () => {
  mockConvertInWorker.mockRejectedValue(new WorkerStartError('refused by the CSP'));

  expect(await convertFile(file, 'html', signal())).toEqual(conversion);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('refused by the CSP'));
});

it('still refuses a bad file by name on the main thread', async () => {
  mockConvertInWorker.mockRejectedValue(new WorkerStartError('refused'));
  const huge = new File([new Uint8Array(BOOKMARK_CONVERTER_MAX_BYTES + 1)], 'huge.csv');

  await expect(convertFile(huge, 'html', signal())).rejects.toThrow('too large');
});

it.each([
  ['a file the worker refused', () => Promise.resolve({ ok: false, message: 'too large' })],
  ['a timeout', () => Promise.reject(new Error('too large'))],
])('does not run %s again on the main thread', async (_, answer) => {
  mockConvertInWorker.mockImplementation(answer);

  await expect(convertFile(file, 'html', signal())).rejects.toThrow('too large');
  expect(warn).not.toHaveBeenCalled();
});

it('does not start over for a conversion the page has already dropped', async () => {
  const dropped = new AbortController();
  mockConvertInWorker.mockImplementation(() => {
    dropped.abort();
    return Promise.reject(new WorkerStartError('refused'));
  });

  await expect(convertFile(file, 'html', dropped.signal)).rejects.toThrow('refused');
  expect(warn).not.toHaveBeenCalled();
});
