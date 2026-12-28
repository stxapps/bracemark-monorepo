// The Account settings section — the expo port of bracemark-web's
// `(app)/settings/[section]/_account/account-section.tsx` (the canonical doc:
// the overview-plus-sub-views shape, why Delete account demands a fresh
// password even with a live session, why sign-out is NOT duplicated here — the
// links ⋯ menu owns it on this platform). Sub-views are in-section VIEW STATE
// (a local `view` swap), not routes, exactly like web.

import { type ComponentRef, useRef, useState } from 'react';
import { Keyboard, Pressable, type TextInput, View } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import {
  CircleAlert,
  FileKey,
  KeyRound,
  MonitorSmartphone,
  RotateCcwKey,
  ShieldCheck,
  Trash2,
  UserX,
} from 'lucide-react-native';

import {
  InvalidCredentialsError,
  InvalidRecoveryCodeError,
  SubscriptionActiveError,
  UnconfirmedSaveError,
  useAuth,
  useChangePassword,
  useDeleteAccount,
  useEntitlements,
  useHasRecoveryDoor,
  useRecoveryCode,
} from '@stxapps/expo-react';
import {
  hasRecoveryDoorQueryKey,
  hasRecoveryDoorQueryOptions,
  KEY_CHANGE_COPY,
  KEY_FILE_COPY,
  NEW_PASSWORD_COPY,
  RECOVERY_CODE_COPY,
  SESSION_COPY,
  useApiClient,
  useSignOutOthers,
} from '@stxapps/react';

import { ErrorText } from '../../components/error-text';
import { FirstLineSlot } from '../../components/first-line-slot';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { Text } from '../../components/ui/text';
import { advanceTo, shownSecretKeyboardType } from '../../lib/input-keyboard';
import { cn } from '../../lib/utils';
import { CopySecretButton } from '../auth/copy-secret-button';
import { NewPasswordField, useNewPassword } from '../auth/new-password-field';
import { PasswordInput } from '../auth/password-input';
import { ShowOnceSecret } from '../auth/show-once-secret';
import { AccountUsernameField } from './account-username-field';
import { ChangeKeyView } from './change-key-view';
import { KeyFileView } from './key-file-view';
import { SettingsHeader, SettingsNotice, SettingsPane, SettingsRow } from './settings-kit';

type AccountView =
  | 'overview'
  | 'change-password'
  | 'change-key'
  | 'recovery'
  | 'key-file'
  | 'sign-out-others'
  | 'delete';

function DeleteAccountView({ onBack }: { onBack: () => void }) {
  const router = useRouter();
  const { subscription } = useEntitlements();
  const { mutate, isPending, error, reset } = useDeleteAccount();
  const [password, setPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  // Reveal each "you still need to…" nudge only after a submit that was missing it.
  // The checkbox already worked this way; the password now matches it rather than
  // holding the button down (docs/account.md, _when a submit is allowed to be
  // `disabled`_).
  const [passwordNudge, setPasswordNudge] = useState(false);
  const [nudge, setNudge] = useState(false);

  // The same rule the server enforces with its 409: a subscription that would
  // keep billing (renewing, or in dunning) must be canceled first. Pre-warning
  // from the cached entitlements read spares the user typing their password
  // into a call that's going to be refused — but the SERVER check is the gate.
  const subscriptionBlocks = subscription.status === 'grace' || subscription.willRenew;

  const onSubmit = () => {
    if (isPending) return;
    // The three submits in this file drop the keyboard first: each answers BELOW
    // its button (the `mt-3` ErrorText), which is the band a keyboard left up by
    // the still-focused password field covers. docs/soft-keyboard.md, _a submit
    // drops it_.
    Keyboard.dismiss();
    // Report BOTH misses at once — a user who submits an empty form should not have
    // to discover the second requirement after satisfying the first.
    setPasswordNudge(password.length === 0);
    setNudge(!confirmed);
    if (password.length === 0 || !confirmed) return;
    mutate({ password });
  };

  const errorText =
    error == null
      ? null
      : error instanceof SubscriptionActiveError
        ? 'Your subscription is still active. Cancel it first, then come back — your data stays put until you do.'
        : error instanceof InvalidCredentialsError
          ? 'Incorrect password.'
          : `Something went wrong: ${error.message} Nothing was deleted — please try again.`;

  return (
    <View>
      {/* All three paragraphs go THROUGH the header — the trailing two used to
          hang off it on `mt-3`. That fixes a 32 on web and moves this platform
          12 → 16, the step the header's column now sets for every description that
          has more than one paragraph. The web twin carries the note. */}
      <SettingsHeader
        title="Delete account"
        back={{ label: 'Account', onPress: onBack }}
        description={
          <>
            <Text className="text-sm text-muted-foreground">
              Permanently delete your account and everything in it: all your data on all your
              devices, your account keys, and every signed-in session.
            </Text>
            <Text className="text-sm text-muted-foreground">
              Your username stays reserved and can’t be registered again — by you or anyone else. If
              you have a canceled subscription with paid time remaining, that time is forfeited.
              Consider exporting your data first (Settings → Data).
            </Text>
            <Text className="text-sm font-medium text-destructive">
              This can’t be undone. There is no grace period, and we don’t bring a deleted account
              back from a backup.
            </Text>
          </>
        }
      />

      {subscriptionBlocks && (
        <SettingsNotice
          className="mt-4"
          icon={<Icon as={CircleAlert} className="size-4 text-muted-foreground" />}
        >
          <Text className="text-sm text-muted-foreground">
            You have an active subscription. Cancel it in{' '}
            <Text
              className="text-sm text-muted-foreground underline"
              onPress={() => router.push('/settings/subscription')}
            >
              Subscription settings
            </Text>{' '}
            first — deleting the account doesn’t stop the billing.
          </Text>
        </SettingsNotice>
      )}

      {/* Fresh proof, not just the session: the server only accepts this call
          signed by a key the password unwraps, so the password is required here
          even though you're signed in.
          ⚠ NO USERNAME BESIDE IT, unlike change password. This form goes away
          because the account is gone, and with the account's name beside the
          password, Google Password Manager offered to save the deleted account's
          password (docs/password-manager.md, _a password that only proves who you
          are_). */}
      <View className="mt-6 max-w-sm gap-2">
        <Text className="text-sm font-medium">Confirm your password</Text>
        {/* `aria-label` because the Text above is only visually adjacent — RN
            has no <label for>. `testID`s here and below are the e2e contract
            (docs/e2e.md, _the testID contract_). */}
        <PasswordInput
          testID="delete-account-password"
          aria-label="Confirm your password"
          autoComplete="current-password"
          value={password}
          editable={!isPending}
          className={cn(passwordNudge && 'border-destructive')}
          onChangeText={(text) => {
            setPassword(text);
            setPasswordNudge(false);
            if (error) reset();
          }}
        />
        {passwordNudge && <ErrorText>Please enter your password to confirm.</ErrorText>}
      </View>

      {/* The row IS the checkbox to a screen reader, not a button wrapping one:
          Pressable defaults to `accessible`, which collapses the inner Checkbox's
          own semantics into this node — so the role and the checked state have to
          be re-declared here or the whole row announces as untyped text. */}
      <Pressable
        role="checkbox"
        testID="delete-account-confirm"
        aria-checked={confirmed}
        className="mt-4 flex-row items-start gap-3 rounded-lg border border-border p-3"
        onPress={() => {
          if (isPending) return;
          setConfirmed((v) => !v);
          setNudge(false);
        }}
      >
        <FirstLineSlot textClassName="text-sm">
          <Checkbox
            checked={confirmed}
            disabled={isPending}
            onCheckedChange={(v) => {
              setConfirmed(v === true);
              setNudge(false);
            }}
          />
        </FirstLineSlot>
        <Text className="min-w-0 flex-1 text-sm">
          Yes, I understand my account and all my data will be permanently deleted, with no way
          back.
        </Text>
      </Pressable>

      {nudge && <ErrorText className="mt-2">Please tick the box above to confirm.</ErrorText>}

      <View className="mt-6 flex-row">
        {/* `subscriptionBlocks` is the one disable this view keeps: the
            SettingsNotice above states it in full and links where to fix it, so the
            dimmed button sits under its own explanation. */}
        <Button
          variant="destructive"
          testID="delete-account-submit"
          disabled={isPending || subscriptionBlocks}
          onPress={onSubmit}
        >
          <Icon as={Trash2} className="size-4" />
          <Text>{isPending ? 'Deleting account…' : 'Delete account forever'}</Text>
        </Button>
      </View>

      {errorText && (
        <ErrorText className="mt-3" icon={CircleAlert}>
          {errorText}
        </ErrorText>
      )}
    </View>
  );
}

// Change the password door. Prove an existing door — the current password (usual)
// or the recovery code ("I forgot it") — then set a new password gated by the same
// zxcvbn floor as create-account. A tier-1 rotation: the DEK/keys/data and the
// session are all unchanged, so there's nothing to re-sign-in.
function ChangePasswordView({ onBack }: { onBack: () => void }) {
  const changePassword = useChangePassword();
  const { username } = useAuth();
  const [useRecovery, setUseRecovery] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [showNew, setShowNew] = useState(false);

  // Create-account's field, the same one: generated words already in a real field,
  // editable into your own behind the same floors (web's note has the rest).
  // `username` is the penalty term: it was MISSING here while create-account passed
  // it, so a username-derived password could fail at signup and pass at rotation.
  // Compared against the current password only when that is the proof: on the
  // recovery-code path the user has said they don’t know it, and whatever is left
  // over from the password field is not what they are rotating away from.
  const newPassword = useNewPassword({
    username,
    currentPassword: useRecovery ? undefined : currentPassword,
  });
  // Return on the proof field goes on to the new password (lib/input-keyboard.ts).
  const newPasswordRef = useRef<ComponentRef<typeof TextInput>>(null);
  const advance = advanceTo(newPasswordRef);

  const proofReady = useRecovery ? recoveryCode !== '' : currentPassword !== '';

  const onSubmit = async () => {
    // `newPassword.ok` still returns silently: the button IS disabled for it, and
    // legibly so — the permanent message line under the field is the gate itself.
    // An empty proof field has no such line, so it says so instead
    // (docs/account.md, _when a submit is allowed to be `disabled`_). Same slot as
    // "Incorrect password." below.
    if (changePassword.isPending || !newPassword.ok) return;
    Keyboard.dismiss(); // the answer lands below the button — see DeleteAccountView
    if (!proofReady) {
      setError(useRecovery ? 'Enter your recovery code.' : 'Enter your current password.');
      return;
    }
    setError(null);
    try {
      await changePassword.mutateAsync({
        newPassword: newPassword.password,
        proof: useRecovery
          ? { kind: 'recovery', recoveryCode }
          : { kind: 'password', currentPassword },
      });
      setDone(true);
    } catch (err) {
      if (err instanceof InvalidCredentialsError) setError('Incorrect password.');
      else if (err instanceof InvalidRecoveryCodeError) setError('That recovery code didn’t work.');
      // No answer, and the hook could not reach the server to settle it either (it
      // tests the new password against the door first: use-change-password.ts). So
      // say it is unknown, and that a retry is safe: if the change landed, the retry
      // finds the new password already opening and ends on the done screen.
      else if (err instanceof UnconfirmedSaveError) {
        setError(
          'We didn’t get an answer, so we can’t tell yet whether your password changed. Check your connection and try again.',
        );
      } else setError('Could not change your password. Please try again.');
    }
  };

  // The save is asked for here, after the change, and the new password stays one press
  // away until the user leaves — web's note on its done screen has the argument,
  // including why there is no check step as create-account has, and why this screen
  // and RecoveryCodeView's share one shape.
  if (done) {
    return (
      <View>
        <SettingsHeader title="Change password" back={{ label: 'Account', onPress: onBack }} />
        <View className="mt-3 max-w-sm gap-3">
          <View className="flex-row items-start gap-2">
            <FirstLineSlot textClassName="text-sm">
              <Icon as={ShieldCheck} className="size-4 text-primary" />
            </FirstLineSlot>
            <Text className="min-w-0 flex-1 text-sm">{SESSION_COPY.passwordChanged}</Text>
          </View>
          <Text className="text-sm text-muted-foreground">{NEW_PASSWORD_COPY.afterChange}</Text>
          <Pressable
            testID="change-password-show-new"
            role="button"
            aria-expanded={showNew}
            onPress={() => setShowNew((shown) => !shown)}
            hitSlop={8}
            className="self-start py-1"
          >
            <Text className="text-sm text-muted-foreground underline">
              {NEW_PASSWORD_COPY.showNew}
            </Text>
          </Pressable>
          {showNew ? (
            <>
              <View
                aria-label={NEW_PASSWORD_COPY.shownLabel}
                className="rounded-lg border border-border bg-muted/40 px-3 py-2.5"
              >
                <Text testID="change-password-shown-new" selectable className="font-mono text-sm">
                  {newPassword.password}
                </Text>
              </View>
              <CopySecretButton secret={newPassword.password} />
            </>
          ) : null}
          {/* 24 below whatever is last, so the toggle's 8 of slop stays under half the
              gap. */}
          <View className="mt-3 flex-row">
            <Button testID="change-password-done" onPress={onBack}>
              <Text>Done</Text>
            </Button>
          </View>
        </View>
        {/* Background reading, after the way out, under the hairline the form puts it
            beneath. The web twin carries the note on its two cases. */}
        <View className="mt-6 max-w-sm gap-2 border-t border-border pt-4">
          <Text className="text-xs text-muted-foreground">{SESSION_COPY.lostDevice}</Text>
          <Text className="text-xs text-muted-foreground">
            A password change doesn’t lock out someone who used your old password to take your key:
            the key is what signs you in, and it doesn’t change. If that may have happened, choose
            Change encryption key in Settings → Account.
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View>
      <SettingsHeader
        title="Change password"
        description="You’ll need your current password. There is no email reset, so keep the new one safe."
        back={{ label: 'Account', onPress: onBack }}
      />

      <View className="mt-6 max-w-sm gap-4">
        {/* A `current-password` and a `new-password` and no username, so a password
            manager asked to update a saved login has to guess which one, or files
            the new password as an entry with no name. It reads this field instead. */}
        <AccountUsernameField testID="change-password-username" username={username} />
        {useRecovery ? (
          <View className="gap-2">
            <Text className="text-sm font-medium">Recovery code</Text>
            <Input
              // Named directly: RN has no <label for>, so the Text above names
              // nothing to a screen reader. Same for the two password fields
              // below and RecoveryCodeView's.
              aria-label="Recovery code"
              autoCapitalize="characters"
              keyboardType={shownSecretKeyboardType()}
              className="font-mono"
              value={recoveryCode}
              editable={!changePassword.isPending}
              {...advance}
              onChangeText={(text) => {
                setRecoveryCode(text);
                if (error) setError(null);
              }}
            />
          </View>
        ) : (
          <View className="gap-2">
            <Text className="text-sm font-medium">Current password</Text>
            <PasswordInput
              testID="change-password-current"
              aria-label="Current password"
              autoComplete="current-password"
              value={currentPassword}
              editable={!changePassword.isPending}
              {...advance}
              onChangeText={(text) => {
                setCurrentPassword(text);
                if (error) setError(null);
              }}
            />
          </View>
        )}
        <Pressable
          role="button"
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
          testID="change-password-new"
          disabled={changePassword.isPending}
          onEdit={() => {
            if (error) setError(null);
          }}
        />
        {/* The message belongs to the BUTTON — it's what the press answered with —
            so it rides inside the button's wrapper at `mt-3` rather than standing as
            another item in this column's `gap-4`. Same 12 as DeleteAccountView and
            SignOutOtherDevicesView, which already sit outside a gapped parent. It
            has to be nested to get it: a margin on a flex ITEM adds to the gap
            (16 + 12), it doesn't replace it. */}
        <View>
          <View className="flex-row">
            <Button
              testID="change-password-submit"
              disabled={changePassword.isPending || !newPassword.ok}
              onPress={() => void onSubmit()}
            >
              <Text>{changePassword.isPending ? 'Changing…' : 'Change password'}</Text>
            </Button>
          </View>
          {error ? (
            <ErrorText className="mt-3" icon={CircleAlert}>
              {error}
            </ErrorText>
          ) : null}
        </View>

        {/* Honest boundary of what a password change is: a door rotation, not a
            DEK rotation (docs/account.md) — see web for the full note. */}
        <Text className="mt-2 border-t border-border pt-4 text-xs text-muted-foreground">
          Changing your password replaces how you sign in — it doesn’t re-encrypt data you’ve
          already synced. If someone could know or guess your old password, choose Change encryption
          key in Settings → Account instead. It gives you a new password too.
        </Text>
      </View>
    </View>
  );
}

// Generate or regenerate the recovery door. Prove the current password, mint a new
// code server-side, and show it ONCE. Regenerating invalidates any previous code.
function RecoveryCodeView({
  onBack,
  hasRecovery,
}: {
  onBack: () => void;
  // `undefined` while the lookup is in flight, which is not the same as `false`.
  hasRecovery: boolean | undefined;
}) {
  const recovery = useRecoveryCode();
  const { username } = useAuth();
  const queryClient = useQueryClient();
  const [currentPassword, setCurrentPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const api = useApiClient();
  // FROZEN AT THE MINT, NOT AT MOUNT. A successful mint sets the recovery-door query
  // to true underneath us, and the copy has to describe the account as it was before
  // this view's own write. But freezing at mount froze whatever the lookup had said
  // by then, and on a slow network that was nothing yet, read as "no code": a user
  // who opened this right after a load saw "Set up a recovery code" with no warning
  // that their existing one would stop working, then "set up" instead of "replaced"
  // (WEB-ACCOUNT-008, on staging). So until a mint starts the copy follows the
  // lookup, warning while it is unknown, and the submit waits for its answer.
  const [hadAtMint, setHadAtMint] = useState<boolean | null>(null);
  const [starting, setStarting] = useState(false);
  const hadRecovery = hadAtMint ?? hasRecovery ?? true;
  const busy = starting || recovery.isPending;

  const onSubmit = async () => {
    if (busy) return;
    Keyboard.dismiss(); // the answer lands below the button — see DeleteAccountView
    // Empty answers out loud rather than holding the button down; the slot below
    // the button is the same one "Incorrect password." uses.
    if (currentPassword === '') {
      setError('Enter your current password.');
      return;
    }
    setError(null);
    // The lookup's answer, waited for if it is still in flight (the same request, not
    // a second one). A failed lookup is read as "had one": the warning is the safe
    // side of a guess.
    setStarting(true);
    const had =
      hasRecovery ??
      (await queryClient
        .ensureQueryData(hasRecoveryDoorQueryOptions(api, username))
        .catch(() => true));
    setHadAtMint(had);
    setStarting(false);
    try {
      const result = await recovery.mutateAsync({
        proof: { kind: 'password', currentPassword },
      });
      setCode(result.recoveryCode);
      // The mint landed, so the door exists: say so in the cache at once, then refresh.
      // Invalidating alone left a window, until the refetch answered, where the
      // overview still showed its "no recovery code" nudge and a second visit here
      // froze `hadRecovery` as false: "Generate recovery code" with no warning that the
      // code just made would stop working, then "set up" instead of "replaced".
      queryClient.setQueryData([...hasRecoveryDoorQueryKey, username], true);
      void queryClient.invalidateQueries({ queryKey: hasRecoveryDoorQueryKey });
    } catch (err) {
      if (err instanceof InvalidCredentialsError) setError('Incorrect password.');
      // The save went out and nothing came back. If it landed, the old code is dead
      // and the new one was never shown, so the only safe act is another one.
      else if (err instanceof UnconfirmedSaveError) {
        // It may have landed, so the door may exist now whatever the lookup said.
        void queryClient.invalidateQueries({ queryKey: hasRecoveryDoorQueryKey });
        setError(
          'We didn’t get an answer, so your old recovery code may no longer work. Generate a new one now.',
        );
      } else setError('Could not generate a recovery code. Please try again.');
    }
  };

  // The code is live by the time this renders, and the screen says so first; the way
  // out is ordinary, because leaving unsaved costs only a fresh mint. Web's note has
  // the argument.
  if (code) {
    return (
      <View>
        <SettingsHeader
          title={RECOVERY_CODE_COPY.title}
          back={{ label: 'Account', onPress: onBack }}
        />
        {/* Change password's done screen in shape, as on web. */}
        <View className="mt-3 max-w-sm gap-3">
          <View className="flex-row items-start gap-2">
            <FirstLineSlot textClassName="text-sm">
              <Icon as={ShieldCheck} className="size-4 text-primary" />
            </FirstLineSlot>
            <Text testID="recovery-code-minted" className="min-w-0 flex-1 text-sm">
              {hadRecovery ? RECOVERY_CODE_COPY.minted.replaced : RECOVERY_CODE_COPY.minted.first}
            </Text>
          </View>
          <Text className="text-sm text-muted-foreground">{RECOVERY_CODE_COPY.saveIt}</Text>
          <ShowOnceSecret
            testID="recovery-code-shown"
            secret={code}
            label={RECOVERY_CODE_COPY.secretLabel}
          />
          <Text className="text-sm text-muted-foreground">{RECOVERY_CODE_COPY.shownOnce}</Text>
          <View className="mt-3 flex-row">
            <Button testID="recovery-code-done" onPress={onBack}>
              <Text>Done</Text>
            </Button>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View>
      <SettingsHeader
        title="Recovery code"
        description={
          hadRecovery
            ? 'Generate a new recovery code. Your previous code will stop working.'
            : 'Set up a recovery code — a second way into your account if you lose your password.'
        }
        back={{ label: 'Account', onPress: onBack }}
      />

      <View className="mt-6 max-w-sm gap-4">
        {/* ⚠ NO USERNAME BESIDE IT, as on delete account. The password here only
            proves who you are; it is not new, so there is nothing to save. A manager
            still fills it, and with the account's name beside it Google Password
            Manager and iOS both offered "Save password?" as the form went away, which
            reads as saving the code just shown (docs/password-manager.md, _a password
            that only proves who you are_). */}
        <View className="gap-2">
          <Text className="text-sm font-medium">Current password</Text>
          <PasswordInput
            testID="recovery-code-current"
            aria-label="Current password"
            autoComplete="current-password"
            value={currentPassword}
            editable={!busy}
            onChangeText={(text) => {
              setCurrentPassword(text);
              if (error) setError(null);
            }}
          />
        </View>
        {/* Inside the button's wrapper, at 12 — see ChangePasswordView above for why
            nested rather than a margin on the flex item. */}
        <View>
          <View className="flex-row">
            <Button testID="recovery-code-submit" disabled={busy} onPress={() => void onSubmit()}>
              <Text>
                {busy
                  ? 'Generating…'
                  : hadRecovery
                    ? 'Generate new code'
                    : 'Generate recovery code'}
              </Text>
            </Button>
          </View>
          {error ? (
            <ErrorText className="mt-3" icon={CircleAlert}>
              {error}
            </ErrorText>
          ) : null}
        </View>
      </View>
    </View>
  );
}

// Sign out every OTHER device, keeping this one. Session-only (no password
// re-entry): the server's library comes back with a sign-in, a device's unsynced
// edits don't (the web twin's note) — this dedicated view IS the confirm step (the
// section uses in-section views, not modal dialogs).
function SignOutOtherDevicesView({ onBack }: { onBack: () => void }) {
  const signOutOthers = useSignOutOthers();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const onConfirm = async () => {
    if (signOutOthers.isPending) return;
    setError(null);
    try {
      await signOutOthers.mutateAsync();
      setDone(true);
    } catch {
      setError('Could not sign out your other devices. Please try again.');
    }
  };

  return (
    <View>
      {/* Description, not a loose paragraph — the web twin carries the note. It
          drops once the job is done, because what stands there then is the receipt
          below. */}
      <SettingsHeader
        title="Sign out other devices"
        back={{ label: 'Account', onPress: onBack }}
        description={done ? undefined : SESSION_COPY.signOutOthers.description}
      />
      {done ? (
        <View className="mt-3 flex-row items-start gap-2">
          <FirstLineSlot textClassName="text-sm">
            <Icon as={ShieldCheck} className="size-4 text-primary" />
          </FirstLineSlot>
          <Text className="min-w-0 flex-1 text-sm">{SESSION_COPY.signOutOthers.done}</Text>
        </View>
      ) : (
        <>
          <View className="mt-6 flex-row">
            <Button onPress={() => void onConfirm()} disabled={signOutOthers.isPending}>
              <Text>{signOutOthers.isPending ? 'Signing out…' : 'Sign out other devices'}</Text>
            </Button>
          </View>
          {error ? (
            <ErrorText className="mt-3" icon={CircleAlert}>
              {error}
            </ErrorText>
          ) : null}
        </>
      )}
    </View>
  );
}

export function AccountSection() {
  const { username } = useAuth();
  const [view, setView] = useState<AccountView>('overview');
  const hasRecovery = useHasRecoveryDoor();

  return (
    <SettingsPane viewKey={view}>
      {view === 'overview' ? (
        <>
          <SettingsHeader
            title="Account"
            description="Your account is your username and password. There is no email address on it."
          />

          <SettingsRow
            title="Username"
            description={
              <Text numberOfLines={1} className="text-sm text-muted-foreground">
                {username}
              </Text>
            }
          />

          {hasRecovery.data === false ? (
            <SettingsNotice
              icon={<Icon as={CircleAlert} className="size-4 text-muted-foreground" />}
            >
              <Text className="text-sm text-muted-foreground">
                You haven’t set up a recovery code. Without one, a lost password means a lost
                account — there is no email reset.{' '}
                <Text
                  className="text-sm text-muted-foreground underline"
                  onPress={() => setView('recovery')}
                >
                  Set one up
                </Text>
                .
              </Text>
            </SettingsNotice>
          ) : null}

          <View className="gap-3">
            <SettingsRow
              icon={<Icon as={KeyRound} className="size-5 text-muted-foreground" />}
              title="Change password"
              description="Set a new password using your current one or your recovery code."
              testID="change-password-open"
              onPress={() => setView('change-password')}
            />
            <SettingsRow
              icon={<Icon as={ShieldCheck} className="size-5 text-muted-foreground" />}
              title="Recovery code"
              description={
                hasRecovery.data === false
                  ? 'Not set up yet — add a way back into your account.'
                  : 'Generate a new recovery code (replaces the old one).'
              }
              testID="recovery-code-open"
              onPress={() => setView('recovery')}
            />
            <SettingsRow
              icon={<Icon as={RotateCcwKey} className="size-5 text-muted-foreground" />}
              title={KEY_CHANGE_COPY.title}
              description={KEY_CHANGE_COPY.row}
              testID="change-key-open"
              onPress={() => setView('change-key')}
            />
            <SettingsRow
              icon={<Icon as={FileKey} className="size-5 text-muted-foreground" />}
              title={KEY_FILE_COPY.title}
              description={KEY_FILE_COPY.row}
              testID="key-file-open"
              onPress={() => setView('key-file')}
            />
            <SettingsRow
              icon={<Icon as={MonitorSmartphone} className="size-5 text-muted-foreground" />}
              title="Sign out other devices"
              description="End every other signed-in session but this one."
              onPress={() => setView('sign-out-others')}
            />
            <SettingsRow
              icon={<Icon as={UserX} className="size-5 text-destructive" />}
              title="Delete account"
              description="Permanently delete your account and all your data."
              testID="delete-account-open"
              onPress={() => setView('delete')}
              destructive
            />
          </View>
        </>
      ) : view === 'change-password' ? (
        <ChangePasswordView onBack={() => setView('overview')} />
      ) : view === 'change-key' ? (
        <ChangeKeyView onBack={() => setView('overview')} />
      ) : view === 'key-file' ? (
        <KeyFileView onBack={() => setView('overview')} />
      ) : view === 'recovery' ? (
        <RecoveryCodeView onBack={() => setView('overview')} hasRecovery={hasRecovery.data} />
      ) : view === 'sign-out-others' ? (
        <SignOutOtherDevicesView onBack={() => setView('overview')} />
      ) : (
        <DeleteAccountView onBack={() => setView('overview')} />
      )}
    </SettingsPane>
  );
}
