// Settings → Account → Download key file: the expo port of bracemark-web's
// `_account/key-file-view.tsx` (docs/cryptography.md, _the key file_). The share sheet is
// how a file is saved here, and it says for itself where the file went, so there is no
// "saved" line: closing the sheet without choosing looks the same to us.

import { View } from 'react-native';
import * as Sharing from 'expo-sharing';
import { CircleAlert, Download } from 'lucide-react-native';

import { useKeyFile } from '@stxapps/expo-react';
import { KEY_FILE_COPY, KEY_FILE_MIME } from '@stxapps/react';

import { ErrorText } from '../../components/error-text';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Text } from '../../components/ui/text';
import { SettingsHeader } from './settings-kit';

export function KeyFileView({ onBack }: { onBack: () => void }) {
  return (
    <View className="gap-6">
      <SettingsHeader
        title={KEY_FILE_COPY.title}
        back={{ label: 'Account', onPress: onBack }}
        description={[KEY_FILE_COPY.description, KEY_FILE_COPY.limits, KEY_FILE_COPY.stale].map(
          (line) => (
            <Text key={line} className="text-sm text-muted-foreground">
              {line}
            </Text>
          ),
        )}
      />
      <KeyFileDownload />
    </View>
  );
}

/** The button and what it answers with. Also on the done screen of a key change. */
export function KeyFileDownload() {
  const keyFile = useKeyFile();

  const onSave = () =>
    keyFile.mutate(undefined, {
      onSuccess: (uri) => {
        void Sharing.shareAsync(uri, {
          mimeType: KEY_FILE_MIME,
          dialogTitle: KEY_FILE_COPY.title,
        }).catch(() => {
          // Dismissed, or no target. The button is still there.
        });
      },
    });

  return (
    <View>
      <View className="flex-row">
        <Button
          variant="outline"
          testID="key-file-download"
          disabled={keyFile.isPending}
          onPress={onSave}
        >
          <Icon as={Download} className="size-4" />
          <Text>{keyFile.isPending ? KEY_FILE_COPY.saving : KEY_FILE_COPY.download}</Text>
        </Button>
      </View>
      {keyFile.isError ? (
        <ErrorText className="mt-3" icon={CircleAlert}>
          {KEY_FILE_COPY.failed}
        </ErrorText>
      ) : null}
    </View>
  );
}
