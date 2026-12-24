import {
  type ConversionMessage,
  type ConversionRequest,
  convertBookmarkFile,
} from './convert-bookmark-file';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ConversionRequest>) => void) | null;
  postMessage(message: ConversionMessage): void;
};

scope.onmessage = async (event) => scope.postMessage(await convertBookmarkFile(event.data));
