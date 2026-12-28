'use client';

import { type SubmitEvent, useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';

import { DATA_MOVE_COPY, type DataMove, dataMoveView, useDataMove } from '@stxapps/react';
import { InvalidCredentialsError } from '@stxapps/web-react';
import { PasswordInput } from '@stxapps/web-ui/components/auth/password-input';
import { ProgressMeter } from '@stxapps/web-ui/components/progress-meter';
import { Button } from '@stxapps/web-ui/components/ui/button';
import { Label } from '@stxapps/web-ui/components/ui/label';
import { useSignOutFlow } from '@stxapps/web-ui/contexts/sign-out-provider';

// The encryption key was changed and the library is still being copied to the new one
// (docs/cryptography.md, _rotating the DEK_). Sync waits, on every device; the app doesn't.
//
// Two places, one set of words (@stxapps/react's dataMoveView): this notice over the links
// and Settings, where the library is on the device and stays usable, and the gate below,
// on a device whose first sync can't start. The sibling of sync-paused-notice.tsx, which
// carries why this is chrome and not a dialog.
export function DataMoveNotice() {
  const move = useDataMove();
  if (!move.moving) return null;
  return (
    <aside className="flex items-start gap-3 border-b border-border bg-muted/40 px-4 py-3">
      <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <DataMoveBody move={move} />
      </div>
    </aside>
  );
}

/** The first-sync gate's screen: nothing to show behind it, so it adds the way out. */
export function DataMoveGate() {
  const move = useDataMove();
  const { requestSignOut, signingOut } = useSignOutFlow();
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 py-8 safe-area">
      <div className="flex w-full max-w-sm flex-col gap-2">
        <DataMoveBody move={move} />
      </div>
      <Button variant="ghost" size="sm" disabled={signingOut} onClick={requestSignOut}>
        {DATA_MOVE_COPY.signOut}
      </Button>
    </div>
  );
}

function DataMoveBody({ move }: { move: DataMove }) {
  const { meter, lines, action } = dataMoveView(move, { keepOpen: 'tab' });
  return (
    <>
      <p role="status" className="text-sm font-medium">
        {DATA_MOVE_COPY.title}
      </p>
      {/* Polite, and only once this device is at work: before that the lines are standing
          prose, with a time in them that would be read out every minute
          (docs/accessibility.md, _what must NOT announce_). */}
      <div
        aria-live={move.run === 'off' ? undefined : 'polite'}
        className="flex max-w-prose flex-col gap-1 text-sm text-pretty text-muted-foreground"
      >
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {meter ? (
        <ProgressMeter
          label="Encrypting your library again"
          done={meter.done}
          total={meter.total}
          valueText={meter.text}
          className="my-1 max-w-sm"
        />
      ) : null}
      {action === 'continue' || action === 'try-now' ? (
        <Button size="sm" className="mt-1 self-start" onClick={move.continueHere}>
          {action === 'continue' ? DATA_MOVE_COPY.continue : DATA_MOVE_COPY.tryNow}
        </Button>
      ) : null}
      {action === 'unreadable' ? (
        <div className="mt-1 flex flex-wrap gap-2">
          <Button size="sm" onClick={move.retryUnreadable}>
            {DATA_MOVE_COPY.unreadableRetry}
          </Button>
          <Button size="sm" variant="destructive" onClick={move.openWithoutUnreadable}>
            {DATA_MOVE_COPY.unreadableAccept(move.unreadable)}
          </Button>
        </div>
      ) : null}
      {action === 'password' ? <PasswordToContinue move={move} /> : null}
    </>
  );
}

// The old key isn't on this device, most likely because the app was updated in the middle
// of the change. The account's password opens it.
//
// ⚠ `one-time-code` and no HiddenUsername: this password only proves who you are, and the
// form goes away as soon as it is right (docs/password-manager.md, _a password that only
// proves who you are_).
function PasswordToContinue({ move }: { move: DataMove }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy) return;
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
    <form onSubmit={onSubmit} className="mt-1 flex max-w-sm flex-col gap-2">
      <p className="text-sm text-muted-foreground">{DATA_MOVE_COPY.passwordHelp}</p>
      <Label htmlFor="data-move-password">{DATA_MOVE_COPY.passwordLabel}</Label>
      <PasswordInput
        id="data-move-password"
        autoComplete="one-time-code"
        value={password}
        disabled={busy}
        aria-invalid={error !== null}
        onChange={(event) => {
          setPassword(event.target.value);
          setError(null);
        }}
      />
      <Button type="submit" size="sm" className="mt-1 self-start" disabled={busy}>
        {busy ? <Loader2 data-icon="inline-start" className="size-4 animate-spin" /> : null}
        {busy ? DATA_MOVE_COPY.opening : DATA_MOVE_COPY.continue}
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
