// The encryption key was changed and the library is still being copied to the new one: the
// expo port of bracemark-web's `components/data-move-notice.tsx` (the canonical doc;
// docs/cryptography.md, _rotating the DEK_). One set of words, @stxapps/react's
// dataMoveView, drawn over the links and Settings, and as the first-sync gate's screen on a
// device whose first sync can't start.
//
// Divergences from web: a card like sync-paused-notice.tsx's rather than a bar, the screen
// is kept on while this device copies (a phone that locks stops the work), and the password
// field is `current-password` (docs/password-manager.md, _a password that only proves who
// you are_).

import { useState } from 'react';
import { Keyboard, View } from 'react-native';
import { useKeepAwake } from 'expo-keep-awake';
import { CircleAlert, KeyRound } from 'lucide-react-native';

import { InvalidCredentialsError } from '@stxapps/expo-react';
import { DATA_MOVE_COPY, type DataMove, dataMoveView, useDataMove } from '@stxapps/react';

import { useSignOutFlow } from '../contexts/sign-out-provider';
import { PasswordInput } from '../features/auth/password-input';
import { Button } from './ui/button';
import { Icon } from './ui/icon';
import { Text } from './ui/text';
import { ErrorText } from './error-text';
import { FirstLineSlot } from './first-line-slot';
import { ProgressMeter } from './progress-meter';

export function DataMoveNotice() {
  const move = useDataMove();
  if (!move.moving) return null;
  return (
    <View
      testID="data-move-notice"
      className="mx-4 mt-3 flex-row items-start gap-3 rounded-lg border border-border bg-muted/40 p-3"
    >
      <FirstLineSlot textClassName="text-sm">
        <Icon as={KeyRound} className="size-4 text-muted-foreground" />
      </FirstLineSlot>
      <View className="min-w-0 flex-1 gap-2">
        <DataMoveBody move={move} />
      </View>
    </View>
  );
}

/** The first-sync gate's content: nothing to show behind it, so it adds the way out. */
export function DataMoveGate() {
  const move = useDataMove();
  const { requestSignOut, signingOut } = useSignOutFlow();
  return (
    <View testID="data-move-gate" className="w-full max-w-sm gap-6">
      <View className="gap-2">
        <DataMoveBody move={move} />
      </View>
      <Button variant="ghost" size="sm" disabled={signingOut} onPress={requestSignOut}>
        <Text>{DATA_MOVE_COPY.signOut}</Text>
      </Button>
    </View>
  );
}

/**
 * Holds the screen on while this device is copying. Mounted by the app's layout and not by
 * the notice: the copy goes on under screens that don't show one.
 */
export function DataMoveKeepAwake() {
  const { run } = useDataMove();
  return run === 'running' ? <KeepAwake /> : null;
}

function KeepAwake() {
  useKeepAwake('bracemark-data-move');
  return null;
}

function DataMoveBody({ move }: { move: DataMove }) {
  const { meter, lines, action } = dataMoveView(move, { keepOpen: 'app' });
  return (
    <>
      <Text role="status" className="text-sm font-medium">
        {DATA_MOVE_COPY.title}
      </Text>
      {/* Polite, and only once this device is at work (web's note). */}
      <View aria-live={move.run === 'off' ? undefined : 'polite'} className="gap-1">
        {lines.map((line) => (
          <Text key={line} className="text-sm text-muted-foreground">
            {line}
          </Text>
        ))}
      </View>
      {meter ? (
        <ProgressMeter
          label="Encrypting your library again"
          done={meter.done}
          total={meter.total}
          valueText={meter.text}
          className="my-1"
        />
      ) : null}
      {action === 'continue' || action === 'try-now' ? (
        <View className="mt-1 flex-row">
          <Button size="sm" testID="data-move-continue" onPress={move.continueHere}>
            <Text>{action === 'continue' ? DATA_MOVE_COPY.continue : DATA_MOVE_COPY.tryNow}</Text>
          </Button>
        </View>
      ) : null}
      {action === 'unreadable' ? (
        <View className="mt-1 flex-row flex-wrap gap-2">
          <Button size="sm" testID="data-move-retry" onPress={move.retryUnreadable}>
            <Text>{DATA_MOVE_COPY.unreadableRetry}</Text>
          </Button>
          <Button
            size="sm"
            variant="destructive"
            testID="data-move-accept"
            onPress={move.openWithoutUnreadable}
          >
            <Text>{DATA_MOVE_COPY.unreadableAccept(move.unreadable)}</Text>
          </Button>
        </View>
      ) : null}
      {action === 'password' ? <PasswordToContinue move={move} /> : null}
    </>
  );
}

// The old key isn't on this device, most likely because the app was updated in the middle
// of the change. The account's password opens it.
function PasswordToContinue({ move }: { move: DataMove }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async () => {
    if (busy) return;
    Keyboard.dismiss();
    if (password === '') {
      setError(DATA_MOVE_COPY.passwordEmpty);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await move.unlock(password);
    } catch (err) {
      setError(
        err instanceof InvalidCredentialsError
          ? DATA_MOVE_COPY.passwordWrong
          : DATA_MOVE_COPY.passwordFailed,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="mt-1 gap-2">
      <Text className="text-sm text-muted-foreground">{DATA_MOVE_COPY.passwordHelp}</Text>
      <PasswordInput
        testID="data-move-password"
        aria-label={DATA_MOVE_COPY.passwordLabel}
        placeholder={DATA_MOVE_COPY.passwordLabel}
        autoComplete="current-password"
        returnKeyType="go"
        onSubmitEditing={() => void onSubmit()}
        value={password}
        editable={!busy}
        onChangeText={(text) => {
          setPassword(text);
          setError(null);
        }}
      />
      <View className="mt-1 flex-row">
        <Button size="sm" testID="data-move-unlock" disabled={busy} onPress={() => void onSubmit()}>
          <Text>{busy ? DATA_MOVE_COPY.opening : DATA_MOVE_COPY.continue}</Text>
        </Button>
      </View>
      {error ? <ErrorText icon={CircleAlert}>{error}</ErrorText> : null}
    </View>
  );
}
