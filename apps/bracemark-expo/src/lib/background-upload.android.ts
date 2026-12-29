// Android's background upload: a WorkManager task that sends queued edits once there is a
// network, without the app being opened. docs/local-first-sync.md, _a push that outlives
// the screen_.
//
// ⚠ REGISTERED ONLY WHILE EDITS ARE WAITING, and gone once they aren't. A standing task
// would start the app's JavaScript every 15 minutes for nothing, and each request slides
// the session's expiry (docs/sessions.md), so an unused phone would stay signed in for ever.
//
// expo-background-task repeats at `minimumInterval` minutes until it is unregistered, and
// waits that long before the first run. 15 is its floor.

import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';

import type * as ExpoReact from '@stxapps/expo-react';

import { backgroundApiClient } from './api-client';

const TASK = 'bracemark-background-upload';
export const FIRST_TRY_MINUTES = 15;
export const LAST_TRY_MINUTES = 24 * 60;

// Lazy: index.js imports this file ahead of everything, for `defineBackgroundUpload`.
const expoReact = () => require('@stxapps/expo-react') as typeof ExpoReact;

// One change at a time: a register and an unregister side by side can land either way round.
let last: Promise<unknown> = Promise.resolve();
function inTurn(change: () => Promise<void>): Promise<void> {
  const turn = last.then(change).catch((err: unknown) => {
    console.warn('background upload: the task was not updated', err);
  });
  last = turn;
  return turn;
}

// ⚠ Called from index.js, in the bundle's first synchronous pass. Android starts this
// JavaScript with no React tree, and a task defined from a component would not exist.
export function defineBackgroundUpload(): void {
  TaskManager.defineTask(TASK, async () => {
    const result = await expoReact().pushInBackground(backgroundApiClient);
    await (result === 'done' ? cancelBackgroundUpload() : tryLater());
    return BackgroundTask.BackgroundTaskResult.Success;
  });
}

// The app is being left: register the task if edits wait. One already waiting is left
// alone, clock and all.
export function scheduleBackgroundUpload(): Promise<void> {
  return inTurn(async () => {
    if (await expoReact().hasEditsToPush()) {
      await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: FIRST_TRY_MINUTES });
    }
  });
}

// A push that outlived the screen has ended: drop the task if it sent everything. Never the
// other way round. The task ends itself when no retry would help, and its own cycle ends
// here too, so registering would bring it straight back.
export function settleBackgroundUpload(): Promise<void> {
  return inTurn(async () => {
    if (!(await expoReact().hasEditsToPush())) await BackgroundTask.unregisterTaskAsync(TASK);
  });
}

export function cancelBackgroundUpload(): Promise<void> {
  return inTurn(() => BackgroundTask.unregisterTaskAsync(TASK));
}

// Twice the wait after each failure, up to a day: a server that is down, or a network that
// answers nothing, must not start the app 96 times a day. The wait lives in the task's own
// options, which outlast the process.
function tryLater(): Promise<void> {
  return inTurn(async () => {
    // Cancelled meanwhile: the app was opened, and it sends its own edits.
    if (!(await TaskManager.isTaskRegisteredAsync(TASK))) return;
    const options =
      await TaskManager.getTaskOptionsAsync<BackgroundTask.BackgroundTaskOptions>(TASK);
    const waited = options?.minimumInterval ?? FIRST_TRY_MINUTES;
    await BackgroundTask.unregisterTaskAsync(TASK);
    await BackgroundTask.registerTaskAsync(TASK, {
      minimumInterval: Math.min(waited * 2, LAST_TRY_MINUTES),
    });
  });
}
