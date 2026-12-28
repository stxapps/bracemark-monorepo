'use client';

import { type SubmitEvent, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CircleAlert, Loader2, ShieldCheck } from 'lucide-react';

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
import {
  InvalidCredentialsError,
  InvalidRecoveryCodeError,
  type KeyRotation,
  useAuth,
  useRotateKeys,
  useSync,
} from '@stxapps/web-react';
import { HiddenUsername } from '@stxapps/web-ui/components/auth/hidden-username';
import {
  NewPasswordField,
  useNewPassword,
} from '@stxapps/web-ui/components/auth/new-password-field';
import { PasswordInput } from '@stxapps/web-ui/components/auth/password-input';
import { ShowOnceSecret } from '@stxapps/web-ui/components/auth/show-once-secret';
import { Button } from '@stxapps/web-ui/components/ui/button';
import { Input } from '@stxapps/web-ui/components/ui/input';
import { Label } from '@stxapps/web-ui/components/ui/label';

import { SettingsHeader, SettingsNotice } from '../../_components/settings-kit';
import { KeyFileDownload } from './key-file-view';

// Settings → Account → Change encryption key (docs/cryptography.md, _rotating the DEK_).
//
// Three screens: what it does and the proof; save the new password and recovery code; done.
// The change happens at the end of the second one, and until then leaving costs nothing.
// After it there is no way back, so everything a person should know is on the first two.
// Copying the library comes after, and its progress is the notice over Settings, not this
// view's: it goes on when this one is closed.
export type ChangeKeyStep = 'proof' | 'save' | 'done';

export function ChangeKeyView({
  onStep,
  onBack,
}: {
  // Each step is a new page to its reader, so the pane starts it at its top.
  onStep: (step: ChangeKeyStep) => void;
  onBack: () => void;
}) {
  const { prepare, commit } = useRotateKeys();
  const [prepared, setPrepared] = useState<{ rotation: KeyRotation; password: string } | null>(
    null,
  );
  const [cancelled, setCancelled] = useState(false);
  const [done, setDone] = useState(false);

  if (done) return <DoneStep onBack={onBack} />;
  if (prepared) {
    return (
      <SaveStep
        {...prepared}
        onCommit={async () => {
          await commit.mutateAsync(prepared.rotation);
          // Neither secret outlives the screen that showed it.
          setPrepared(null);
          setDone(true);
          onStep('done');
        }}
        onCancel={() => {
          setPrepared(null);
          setCancelled(true);
          onStep('proof');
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
        onStep('save');
      }}
      onBack={onBack}
    />
  );
}

function FormError({ children }: { children: string | null }) {
  if (!children) return null;
  return (
    <p role="alert" className="mt-3 flex items-start gap-2 text-sm text-destructive">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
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

  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy || !newPassword.ok) return;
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
    <>
      <SettingsHeader
        back={{ label: 'Account', onClick: onBack }}
        title={KEY_CHANGE_COPY.title}
        description={
          <>
            <p>{KEY_CHANGE_COPY.intro}</p>
            {KEY_CHANGE_COPY.facts.map((fact) => (
              <p key={fact}>{fact}</p>
            ))}
            <p>{KEY_CHANGE_COPY.dataUse(usage.data?.usedBytes ?? null)}</p>
          </>
        }
      />

      {cancelled ? (
        <SettingsNotice icon={<ShieldCheck className="size-4" />}>
          <span role="status">{KEY_CHANGE_COPY.cancelled}</span>
        </SettingsNotice>
      ) : null}

      <form onSubmit={onSubmit} className="flex max-w-sm flex-col gap-4">
        {/* Change password's fields, so a password manager updates the right login. It may
            offer to before the key has changed; `cancelled` is for whoever then stops. */}
        <HiddenUsername username={username} />
        {useRecovery ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="ck-recovery">Recovery code</Label>
            <Input
              id="ck-recovery"
              autoCapitalize="characters"
              className="font-mono"
              value={recoveryCode}
              disabled={busy}
              onChange={(e) => {
                setRecoveryCode(e.target.value);
                setError(null);
              }}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Label htmlFor="ck-current">Current password</Label>
            <PasswordInput
              id="ck-current"
              autoComplete="current-password"
              value={currentPassword}
              disabled={busy}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                setError(null);
              }}
            />
          </div>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setUseRecovery((v) => !v);
            setError(null);
          }}
          className="-mt-2 self-start text-sm text-muted-foreground underline hover:text-foreground"
        >
          {useRecovery ? 'Use my current password instead' : 'I forgot it — use my recovery code'}
        </button>

        <NewPasswordField
          control={newPassword}
          id="ck-new-password"
          label={NEW_PASSWORD_COPY.label}
          disabled={busy}
          onEdit={() => setError(null)}
        />

        <div>
          {/* `moving` has its reason on screen: the notice above every settings section. */}
          <Button type="submit" disabled={busy || moving || !newPassword.ok}>
            {busy ? <Loader2 data-icon="inline-start" className="size-4 animate-spin" /> : null}
            {busy ? KEY_CHANGE_COPY.preparing : KEY_CHANGE_COPY.prepare}
          </Button>
          <FormError>{error}</FormError>
        </div>
      </form>
    </>
  );
}

// Nothing has changed yet, and both secrets are on screen. The typed check is the one
// thing that stops a person who saved neither: from here on they are the only way in.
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

  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy) return;
    // As the KEK derives it, so a copy that differs only in a trailing space passes here
    // as it would at sign-in.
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
    <>
      <SettingsHeader
        title={KEY_CHANGE_COPY.saveTitle}
        description={sent === null ? KEY_CHANGE_COPY.saveIntro : undefined}
      />
      <div className="flex max-w-sm flex-col gap-6">
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{KEY_CHANGE_COPY.passwordLabel}</p>
          <ShowOnceSecret secret={password} label={KEY_CHANGE_COPY.passwordLabel} />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{KEY_CHANGE_COPY.codeLabel}</p>
          <ShowOnceSecret secret={rotation.recoveryCode} label={KEY_CHANGE_COPY.codeLabel} />
        </div>
        {rotation.blockedCount > 0 ? (
          <p className="text-sm text-muted-foreground">
            {KEY_CHANGE_COPY.blocked(rotation.blockedCount)}
          </p>
        ) : null}
        <p className="text-sm text-muted-foreground">{KEY_CHANGE_COPY.ifThisDeviceStops}</p>

        {sent === 'landed' ? (
          <FormError>{error}</FormError>
        ) : (
          <form onSubmit={onSubmit} className="flex flex-col gap-4">
            {/* ⚠ `one-time-code` and no HiddenUsername. A manager may still hold the
                CURRENT password for this account, and a login-shaped field would be filled
                with that one (docs/password-manager.md, _a password that only proves who
                you are_). */}
            <div className="flex flex-col gap-2">
              <Label htmlFor="ck-check">{KEY_CHANGE_COPY.checkLabel}</Label>
              <PasswordInput
                id="ck-check"
                autoComplete="one-time-code"
                value={typed}
                disabled={busy}
                aria-describedby="ck-check-help"
                onChange={(e) => {
                  setTyped(e.target.value);
                  if (sent === null) setError(null);
                }}
              />
              <p id="ck-check-help" className="text-sm text-muted-foreground">
                {KEY_CHANGE_COPY.checkHelp}
              </p>
            </div>
            <div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={busy}>
                  {busy ? (
                    <Loader2 data-icon="inline-start" className="size-4 animate-spin" />
                  ) : null}
                  {busy ? KEY_CHANGE_COPY.committing : KEY_CHANGE_COPY.commit}
                </Button>
                {/* Gone once it was sent, not disabled: there is nothing left to cancel. */}
                {sent === null ? (
                  <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
                    {KEY_CHANGE_COPY.cancel}
                  </Button>
                ) : null}
              </div>
              <FormError>{error}</FormError>
            </div>
          </form>
        )}
      </div>
    </>
  );
}

function DoneStep({ onBack }: { onBack: () => void }) {
  const { moving } = useDataMove();
  const { bgSyncStatus } = useSync();
  // A clean cycle, not only "no copy to show": there is none to show yet either in the
  // moment before the first cycle is refused.
  const finished = !moving && bgSyncStatus === 'idle';
  const signOutOthers = useSignOutOthers();
  return (
    <>
      <SettingsHeader back={{ label: 'Account', onClick: onBack }} title={KEY_CHANGE_COPY.title} />
      <div className="flex max-w-sm flex-col gap-3">
        <p className="flex items-start gap-2 text-sm text-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
          {KEY_CHANGE_COPY.done}
        </p>
        <p role="status" className="text-sm text-muted-foreground">
          {finished ? KEY_CHANGE_COPY.doneFinished : KEY_CHANGE_COPY.doneNext('tab')}
        </p>
        <Button className="mt-3 self-start" onClick={onBack}>
          Done
        </Button>
      </div>
      <div className="flex max-w-sm flex-col gap-3 border-t border-border pt-4">
        <p className="text-sm text-muted-foreground">{KEY_CHANGE_COPY.signOutOthersHelp}</p>
        <div>
          <Button
            variant="outline"
            disabled={signOutOthers.isPending || signOutOthers.isSuccess}
            onClick={() => signOutOthers.mutate()}
          >
            {signOutOthers.isPending ? 'Signing out…' : KEY_CHANGE_COPY.signOutOthers}
          </Button>
          {signOutOthers.isSuccess ? (
            <p role="status" className="mt-3 text-sm text-muted-foreground">
              {KEY_CHANGE_COPY.signOutOthersDone}
            </p>
          ) : null}
          <FormError>
            {signOutOthers.isError ? KEY_CHANGE_COPY.signOutOthersFailed : null}
          </FormError>
        </div>
      </div>
      <div className="flex max-w-sm flex-col gap-3 border-t border-border pt-4">
        <p className="text-sm text-muted-foreground">{KEY_FILE_COPY.description}</p>
        <p className="text-sm text-muted-foreground">{KEY_FILE_COPY.limits}</p>
        <KeyFileDownload />
      </div>
    </>
  );
}
