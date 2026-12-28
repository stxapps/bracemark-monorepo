// Settings → Account → Change encryption key: the expo port of bracemark-web's
// `_account/change-key-view.tsx` (the canonical doc; docs/cryptography.md, _rotating the
// DEK_). Three screens: what it does and the proof; save the new password and recovery
// code; done. The change happens at the end of the second, and until then leaving costs
// nothing. Copying the library comes after, and its progress is the notice above Settings.

import { type ComponentRef, useRef, useState } from 'react';
import { Keyboard, Pressable, type TextInput, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { CircleAlert, ShieldCheck } from 'lucide-react-native';

import {
  InvalidCredentialsError,
  InvalidRecoveryCodeError,
  type KeyRotation,
  useAuth,
  useRotateKeys,
  useSync,
} from '@stxapps/expo-react';
import {
  KEY_CHANGE_COPY,
  KEY_FILE_COPY,
  keyChangeErrorText,
  NEW_PASSWORD_COPY,
  RotatedSignInFailedError,
  RotationUnconfirmedError,
  storageUsageQueryOptions,
  useApiClient,
  useDataMove,
  useSignOutOthers,
} from '@stxapps/react';
import { canonicalizePassword } from '@stxapps/shared';

import { ErrorText } from '../../components/error-text';
import { FirstLineSlot } from '../../components/first-line-slot';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { Text } from '../../components/ui/text';
import { advanceTo, shownSecretKeyboardType } from '../../lib/input-keyboard';
import { NewPasswordField, useNewPassword } from '../auth/new-password-field';
import { PasswordInput } from '../auth/password-input';
import { ShowOnceSecret } from '../auth/show-once-secret';
import { AccountUsernameField } from './account-username-field';
import { KeyFileDownload } from './key-file-view';
import { useSettingsScroll } from './scroll-host';
import { SettingsHeader, SettingsNotice } from './settings-kit';

type Step = 'proof' | 'save' | 'done';

export function ChangeKeyView({ onBack }: { onBack: () => void }) {
  const { prepare, commit } = useRotateKeys();
  const scroll = useSettingsScroll();
  const [step, setStep] = useState<Step>('proof');
  const [prepared, setPrepared] = useState<{ rotation: KeyRotation; password: string } | null>(
    null,
  );
  const [cancelled, setCancelled] = useState(false);

  // Each step is a new page to its reader, so it starts at its top.
  const go = (next: Step) => {
    setStep(next);
    scroll?.scrollToTop();
  };

  if (step === 'done') return <DoneStep onBack={onBack} />;
  if (step === 'save' && prepared) {
    return (
      <SaveStep
        {...prepared}
        onCommit={async () => {
          await commit.mutateAsync(prepared.rotation);
          // Neither secret outlives the screen that showed it.
          setPrepared(null);
          go('done');
        }}
        onCancel={() => {
          setPrepared(null);
          setCancelled(true);
          go('proof');
        }}
      />
    );
  }
  return (
    <ProofStep
      cancelled={cancelled}
      prepare={prepare.mutateAsync}
      onPrepared={(rotation, password) => {
        setCancelled(false);
        setPrepared({ rotation, password });
        go('save');
      }}
      onBack={onBack}
    />
  );
}

function Muted({ children }: { children: string }) {
  return <Text className="text-sm text-muted-foreground">{children}</Text>;
}

function FormError({ children }: { children: string | null }) {
  if (!children) return null;
  return (
    <ErrorText className="mt-3" icon={CircleAlert}>
      {children}
    </ErrorText>
  );
}

function ProofStep({
  cancelled,
  prepare,
  onPrepared,
  onBack,
}: {
  cancelled: boolean;
  prepare: ReturnType<typeof useRotateKeys>['prepare']['mutateAsync'];
  onPrepared: (rotation: KeyRotation, password: string) => void;
  onBack: () => void;
}) {
  const { username } = useAuth();
  const usage = useQuery(storageUsageQueryOptions(useApiClient()));
  const { moving } = useDataMove();
  const [useRecovery, setUseRecovery] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const newPassword = useNewPassword({
    username,
    currentPassword: useRecovery ? undefined : currentPassword,
  });
  const newPasswordRef = useRef<ComponentRef<typeof TextInput>>(null);
  const advance = advanceTo(newPasswordRef);

  const onSubmit = async () => {
    if (busy || !newPassword.ok) return;
    Keyboard.dismiss();
    if ((useRecovery ? recoveryCode : currentPassword) === '') {
      setError(useRecovery ? 'Enter your recovery code.' : 'Enter your current password.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const rotation = await prepare({
        proof: useRecovery
          ? { kind: 'recovery', recoveryCode }
          : { kind: 'password', currentPassword },
        newPassword: newPassword.password,
      });
      onPrepared(rotation, newPassword.password);
    } catch (err) {
      if (err instanceof InvalidCredentialsError) setError('Incorrect password.');
      else if (err instanceof InvalidRecoveryCodeError) setError('That recovery code didn’t work.');
      else setError(keyChangeErrorText(err));
      setBusy(false);
    }
  };

  return (
    <View>
      <SettingsHeader
        title={KEY_CHANGE_COPY.title}
        back={{ label: 'Account', onPress: onBack }}
        description={
          <>
            <Muted>{KEY_CHANGE_COPY.intro}</Muted>
            {KEY_CHANGE_COPY.facts.map((fact) => (
              <Muted key={fact}>{fact}</Muted>
            ))}
            <Muted>{KEY_CHANGE_COPY.dataUse(usage.data?.usedBytes ?? null)}</Muted>
          </>
        }
      />
      {cancelled ? (
        <SettingsNotice
          className="mt-6"
          icon={<Icon as={ShieldCheck} className="size-4 text-muted-foreground" />}
        >
          <Text role="status" className="text-sm text-muted-foreground">
            {KEY_CHANGE_COPY.cancelled}
          </Text>
        </SettingsNotice>
      ) : null}

      <View className="mt-6 max-w-sm gap-4">
        {/* Change password's fields, so a password manager updates the right login. */}
        <AccountUsernameField testID="change-key-username" username={username} />
        {useRecovery ? (
          <View className="gap-2">
            <Text className="text-sm font-medium">Recovery code</Text>
            <Input
              testID="change-key-recovery"
              aria-label="Recovery code"
              autoCapitalize="characters"
              keyboardType={shownSecretKeyboardType()}
              className="font-mono"
              value={recoveryCode}
              editable={!busy}
              {...advance}
              onChangeText={(text) => {
                setRecoveryCode(text);
                setError(null);
              }}
            />
          </View>
        ) : (
          <View className="gap-2">
            <Text className="text-sm font-medium">Current password</Text>
            <PasswordInput
              testID="change-key-current"
              aria-label="Current password"
              autoComplete="current-password"
              value={currentPassword}
              editable={!busy}
              {...advance}
              onChangeText={(text) => {
                setCurrentPassword(text);
                setError(null);
              }}
            />
          </View>
        )}
        <Pressable
          role="button"
          disabled={busy}
          onPress={() => {
            setUseRecovery((v) => !v);
            setError(null);
          }}
          className="-mt-2 self-start"
        >
          <Text className="text-sm text-muted-foreground underline">
            {useRecovery ? 'Use my current password instead' : 'I forgot it — use my recovery code'}
          </Text>
        </Pressable>

        <NewPasswordField
          control={newPassword}
          label={NEW_PASSWORD_COPY.label}
          shownLabel={NEW_PASSWORD_COPY.shownLabel}
          inputRef={newPasswordRef}
          testID="change-key-new"
          disabled={busy}
          onEdit={() => setError(null)}
        />

        <View>
          <View className="flex-row">
            {/* `moving` has its reason on screen: the notice above every section. */}
            <Button
              testID="change-key-prepare"
              disabled={busy || moving || !newPassword.ok}
              onPress={() => void onSubmit()}
            >
              <Text>{busy ? KEY_CHANGE_COPY.preparing : KEY_CHANGE_COPY.prepare}</Text>
            </Button>
          </View>
          <FormError>{error}</FormError>
        </View>
      </View>
    </View>
  );
}

// Nothing has changed yet, and both secrets are on screen (web's note).
function SaveStep({
  rotation,
  password,
  onCommit,
  onCancel,
}: {
  rotation: KeyRotation;
  password: string;
  onCommit: () => Promise<void>;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // It may have changed, or it has. Either way "nothing changed" is no longer ours to say.
  const [sent, setSent] = useState<'unconfirmed' | 'landed' | null>(null);

  const onSubmit = async () => {
    if (busy) return;
    Keyboard.dismiss();
    if (canonicalizePassword(typed) !== canonicalizePassword(password)) {
      setError(typed === '' ? KEY_CHANGE_COPY.checkEmpty : KEY_CHANGE_COPY.checkMismatch);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onCommit();
    } catch (err) {
      setError(keyChangeErrorText(err));
      if (err instanceof RotatedSignInFailedError) setSent('landed');
      else setSent(err instanceof RotationUnconfirmedError ? 'unconfirmed' : null);
      setBusy(false);
    }
  };

  return (
    <View>
      <SettingsHeader
        title={KEY_CHANGE_COPY.saveTitle}
        description={sent === null ? KEY_CHANGE_COPY.saveIntro : undefined}
      />
      <View className="mt-6 max-w-sm gap-6">
        <View className="gap-2">
          <Text className="text-sm font-medium">{KEY_CHANGE_COPY.passwordLabel}</Text>
          <ShowOnceSecret
            secret={password}
            label={KEY_CHANGE_COPY.passwordLabel}
            testID="change-key-shown-password"
          />
        </View>
        <View className="gap-2">
          <Text className="text-sm font-medium">{KEY_CHANGE_COPY.codeLabel}</Text>
          <ShowOnceSecret
            secret={rotation.recoveryCode}
            label={KEY_CHANGE_COPY.codeLabel}
            testID="change-key-shown-code"
          />
        </View>
        {rotation.blockedCount > 0 ? (
          <Muted>{KEY_CHANGE_COPY.blocked(rotation.blockedCount)}</Muted>
        ) : null}
        <Muted>{KEY_CHANGE_COPY.ifThisDeviceStops}</Muted>

        {sent === 'landed' ? (
          <FormError>{error}</FormError>
        ) : (
          <View className="gap-4">
            {/* No AccountUsernameField. A manager may still hold the CURRENT password for
                this account, and must not be told this is its login. `oneTimeCode` for the
                same reason, as the lock fields have it (docs/password-manager.md). */}
            <View className="gap-2">
              <Text className="text-sm font-medium">{KEY_CHANGE_COPY.checkLabel}</Text>
              <PasswordInput
                testID="change-key-check"
                aria-label={KEY_CHANGE_COPY.checkLabel}
                textContentType="oneTimeCode"
                returnKeyType="go"
                onSubmitEditing={() => void onSubmit()}
                value={typed}
                editable={!busy}
                onChangeText={(text) => {
                  setTyped(text);
                  if (sent === null) setError(null);
                }}
              />
              <Muted>{KEY_CHANGE_COPY.checkHelp}</Muted>
            </View>
            <View>
              <View className="flex-row flex-wrap gap-2">
                <Button testID="change-key-commit" disabled={busy} onPress={() => void onSubmit()}>
                  <Text>{busy ? KEY_CHANGE_COPY.committing : KEY_CHANGE_COPY.commit}</Text>
                </Button>
                {/* Gone once it was sent, not disabled: there is nothing left to cancel. */}
                {sent === null ? (
                  <Button
                    variant="ghost"
                    testID="change-key-cancel"
                    disabled={busy}
                    onPress={onCancel}
                  >
                    <Text>{KEY_CHANGE_COPY.cancel}</Text>
                  </Button>
                ) : null}
              </View>
              <FormError>{error}</FormError>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

function DoneStep({ onBack }: { onBack: () => void }) {
  const { moving } = useDataMove();
  const { bgSyncStatus } = useSync();
  // A clean cycle, not only "no copy to show" (web's note).
  const finished = !moving && bgSyncStatus === 'idle';
  const signOutOthers = useSignOutOthers();
  return (
    <View>
      <SettingsHeader title={KEY_CHANGE_COPY.title} back={{ label: 'Account', onPress: onBack }} />
      <View className="mt-3 max-w-sm gap-3">
        <View className="flex-row items-start gap-2">
          <FirstLineSlot textClassName="text-sm">
            <Icon as={ShieldCheck} className="size-4 text-primary" />
          </FirstLineSlot>
          <Text className="min-w-0 flex-1 text-sm">{KEY_CHANGE_COPY.done}</Text>
        </View>
        <Text role="status" className="text-sm text-muted-foreground">
          {finished ? KEY_CHANGE_COPY.doneFinished : KEY_CHANGE_COPY.doneNext('app')}
        </Text>
        <View className="mt-3 flex-row">
          <Button testID="change-key-done" onPress={onBack}>
            <Text>Done</Text>
          </Button>
        </View>
      </View>
      <View className="mt-6 max-w-sm gap-3 border-t border-border pt-4">
        <Muted>{KEY_CHANGE_COPY.signOutOthersHelp}</Muted>
        <View>
          <View className="flex-row">
            <Button
              variant="outline"
              testID="change-key-sign-out-others"
              disabled={signOutOthers.isPending || signOutOthers.isSuccess}
              onPress={() => signOutOthers.mutate()}
            >
              <Text>
                {signOutOthers.isPending ? 'Signing out…' : KEY_CHANGE_COPY.signOutOthers}
              </Text>
            </Button>
          </View>
          {signOutOthers.isSuccess ? (
            <Text role="status" className="mt-3 text-sm text-muted-foreground">
              {KEY_CHANGE_COPY.signOutOthersDone}
            </Text>
          ) : null}
          <FormError>
            {signOutOthers.isError ? KEY_CHANGE_COPY.signOutOthersFailed : null}
          </FormError>
        </View>
      </View>
      <View className="mt-6 max-w-sm gap-3 border-t border-border pt-4">
        <Muted>{KEY_FILE_COPY.description}</Muted>
        <Muted>{KEY_FILE_COPY.limits}</Muted>
        <KeyFileDownload />
      </View>
    </View>
  );
}
