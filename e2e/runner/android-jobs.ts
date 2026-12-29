import { adbShell } from './process';

// The app's WorkManager jobs, as Android's JobScheduler holds them, and the way to run one
// now. WorkManager is what expo-background-task schedules through, and its first run is 15
// minutes away at the earliest (docs/local-first-sync.md, _a push that outlives the
// screen_), so a case that waited for it would be a case nobody runs.

const APP_ID = 'com.bracemark.app';

export interface ScheduledJob {
  id: string;
  // Newer WorkManagers file their jobs under one, and `cmd jobscheduler run` finds a job
  // only when told it. Absent on an Android from before namespaces.
  namespace?: string;
}

// `dumpsys jobscheduler`, one header line per job (measured, Android 16):
//   JOB androidx.work.systemjobscheduler:u0a137/471: f2b1a37 #Tag#@…@<app>/<…>.SystemJobService
// and without a namespace `JOB #u0a137/471: f2b1a37 <app>/<…>.SystemJobService`.
export function parseWorkManagerJobs(dumpsys: string, appId: string): ScheduledJob[] {
  return dumpsys.split('\n').flatMap((line) => {
    const header = /^\s*JOB (?:([^\s:#]+):|#)\w+\/(\d+): (.*)$/.exec(line);
    if (!header) return [];
    const [, namespace, id, rest] = header;
    const service = rest.split(/[@\s]/).at(-1) ?? '';
    if (!service.startsWith(`${appId}/`) || !service.endsWith('.SystemJobService')) return [];
    return [namespace ? { id, namespace } : { id }];
  });
}

export async function workManagerJobs(deviceId: string): Promise<ScheduledJob[]> {
  return parseWorkManagerJobs(await adbShell(deviceId, ['dumpsys', 'jobscheduler']), APP_ID);
}

// `-f`: whatever it is still waiting for, its delay included.
export async function runJobNow(deviceId: string, job: ScheduledJob): Promise<void> {
  const namespace = job.namespace ? ['-n', job.namespace] : [];
  await adbShell(deviceId, ['cmd', 'jobscheduler', 'run', '-f', ...namespace, APP_ID, job.id]);
}
