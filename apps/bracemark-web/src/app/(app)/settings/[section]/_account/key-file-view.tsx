'use client';

import { useMutation } from '@tanstack/react-query';
import { CircleAlert, Download, Loader2 } from 'lucide-react';

import {
  KEY_FILE_COPY,
  KEY_FILE_MIME,
  keyFileName,
  keyFileText,
  loadKeyFile,
  useApiClient,
} from '@stxapps/react';
import { downloadBlob, useAuth } from '@stxapps/web-react';
import { Button } from '@stxapps/web-ui/components/ui/button';

import { SettingsHeader } from '../../_components/settings-kit';

// Settings → Account → Download key file (docs/cryptography.md, _the key file_).
export function KeyFileView({ onBack }: { onBack: () => void }) {
  return (
    <>
      <SettingsHeader
        back={{ label: 'Account', onClick: onBack }}
        title={KEY_FILE_COPY.title}
        description={
          <>
            <p>{KEY_FILE_COPY.description}</p>
            <p>{KEY_FILE_COPY.limits}</p>
            <p>{KEY_FILE_COPY.stale}</p>
          </>
        }
      />
      <KeyFileDownload />
    </>
  );
}

/** The button and what it answers with. Also on the done screen of a key change. */
export function KeyFileDownload() {
  const api = useApiClient();
  const { username } = useAuth();
  const save = useMutation({
    mutationFn: async () => {
      if (!username) throw new Error('You must be signed in to download your key file.');
      const file = await loadKeyFile(api, username);
      downloadBlob(new Blob([keyFileText(file)], { type: KEY_FILE_MIME }), keyFileName(file));
    },
  });

  return (
    <div>
      <Button variant="outline" disabled={save.isPending} onClick={() => save.mutate()}>
        {save.isPending ? (
          <Loader2 data-icon="inline-start" className="size-4 animate-spin" />
        ) : (
          <Download data-icon="inline-start" className="size-4" />
        )}
        {save.isPending ? KEY_FILE_COPY.saving : KEY_FILE_COPY.download}
      </Button>
      {save.isError ? (
        <p role="alert" className="mt-3 flex items-start gap-2 text-sm text-destructive">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          {KEY_FILE_COPY.failed}
        </p>
      ) : save.isSuccess ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {KEY_FILE_COPY.done}
        </p>
      ) : null}
    </div>
  );
}
