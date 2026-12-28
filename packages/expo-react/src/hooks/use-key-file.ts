import { useMutation } from '@tanstack/react-query';

import { keyFileName, keyFileText, loadKeyFile, useApiClient } from '@stxapps/react';

import { useAuth } from '../contexts/auth-provider';
import { newExportFile } from '../data/cache-files';

// The key file (docs/cryptography.md, _the key file_), written to the cache for the share
// sheet to hand on, where web downloads it. It stays there until sign-out or the next
// export clears the folder: the sheet's target may still be reading it when we'd delete it.
export function useKeyFile() {
  const api = useApiClient();
  const { username } = useAuth();
  return useMutation({
    mutationFn: async (): Promise<string> => {
      if (!username) throw new Error('You must be signed in to save your key file.');
      const contents = await loadKeyFile(api, username);
      const file = newExportFile(keyFileName(contents));
      file.write(keyFileText(contents));
      return file.uri;
    },
  });
}
