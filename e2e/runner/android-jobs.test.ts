import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseWorkManagerJobs } from './android-jobs';

const SERVICE = 'androidx.work.impl.background.systemjob.SystemJobService';
const NAMESPACE = 'androidx.work.systemjobscheduler';

test('finds the app\u2019s WorkManager jobs, with the namespace a run has to name', () => {
  const dumpsys = [
    'Registered 3 jobs:',
    `  JOB ${NAMESPACE}:u0a137/471: f2b1a37 #SomeWorker#@${NAMESPACE}@com.google.android.as/${SERVICE}`,
    `  JOB ${NAMESPACE}:u0a219/12: 5b2c3a #BackgroundTaskWork#@${NAMESPACE}@com.bracemark.app/${SERVICE}`,
    '    u0a219 tag=*job*/com.bracemark.app',
    '  JOB #u0a219/9: aa11bb com.bracemark.app/com.example.OtherJobService',
  ].join('\n');
  assert.deepEqual(parseWorkManagerJobs(dumpsys, 'com.bracemark.app'), [
    { id: '12', namespace: NAMESPACE },
  ]);
});

test('and without one, on an Android from before namespaces', () => {
  const line = `  JOB #u0a219/12: 5b2c3a com.bracemark.app/${SERVICE}`;
  assert.deepEqual(parseWorkManagerJobs(line, 'com.bracemark.app'), [{ id: '12' }]);
  assert.deepEqual(parseWorkManagerJobs(line, 'com.bracemark'), []);
});
