import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';

import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// bracemark-api's tests run INSIDE the Workers runtime (workerd via miniflare), not
// on Node — so `env.DIRECTORY_DB` & co. are real local D1, `env.USER_DATA` is a
// real SQLite-backed Durable Object, and R2 is real. That's the whole reason we
// don't use a Node runner (jest) here: the binding-dependent logic
// (createAccount's claim-then-write, the DO's op log) can only be exercised
// honestly against the actual runtime, where a mock would just encode our
// assumptions back at us.
//
// We point the pool at the committed wrangler config's `development` env —
// bindings live ONLY under `env.*` there (none at top level), so `environment`
// is required. Local emulation means storage is ephemeral and per-run.
export default defineConfig(async () => {
  // D1 migrations are NOT auto-applied by the pool. We read each role's history
  // here in Node (each D1 role has its own dir — see src/db/migrations/README.md)
  // and hand the SQL to the worker as a binding; test/apply-migrations.ts applies
  // them to the (isolated) test databases before each test file.
  const migrationsDir = path.join(import.meta.dirname, 'src/db/migrations');
  const [directoryMigrations, accountsMigrations, sessionsMigrations] = await Promise.all([
    readD1Migrations(path.join(migrationsDir, 'directory')),
    readD1Migrations(path.join(migrationsDir, 'accounts')),
    readD1Migrations(path.join(migrationsDir, 'sessions')),
  ]);

  // The `development` env's `secrets.required` (wrangler.jsonc). In deployed envs
  // these are wrangler SECRETS (never in wrangler.jsonc), so the test pool
  // provides known values for the signature tests (routes/iap.spec.ts) to sign
  // with. The private keys must be REAL keys — lib/appstore.ts / lib/playstore.ts
  // import them via crypto.subtle before signing the store-API JWTs — but the
  // store endpoints themselves are fetchMock'd in routes/iap.spec.ts, so
  // throwaway per-run keys are exactly right.
  //
  // Set in process.env as well as the bindings below: with `secrets.required`
  // declared, wrangler reads those names from process.env
  // (tools/scripts/run-api-dev.sh), so this both silences its per-worker
  // "Missing required secrets" warning and keeps a real key exported in the
  // shell from reaching a test.
  const secrets = {
    PADDLE_WEBHOOK_SECRET: 'test-webhook-secret',
    APPSTORE_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    PLAY_SA_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    PLAY_NOTIFY_TOKEN: 'test-notify-token',
    // Never reaches Paddle: the specs stub globalThis.fetch (lib/paddle.spec.ts
    // also sets its own key).
    PADDLE_API_KEY: 'test-api-key',
  };
  Object.assign(process.env, secrets);

  return {
    test: {
      setupFiles: ['./test/apply-migrations.ts'],
    },
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: './wrangler.jsonc',
          environment: 'development',
        },
        miniflare: {
          // TEST-ONLY, and for Vitest, not for this Worker. Vitest 5's module
          // runner asks whether a debugger is attached (`isInspectorOpen`, in its
          // inspector chunk) by requiring `node:inspector` inside workerd, once per
          // spec file. Without the module the require is caught and nothing fails,
          // but the plugin's module-fallback service first prints "[vitest-plugin]
          // "node:inspector" … is not available" and "Fallback service failed to
          // fetch module" for it, 2 lines × every file. The plugin adds this same
          // flag itself when coverage uses v8, and already gives the test isolate
          // `fs`, `http`, `tty`, `v8` and others that the deployed Worker lacks.
          // So the specs never matched production module for module. Merged into
          // wrangler.jsonc's flags, not replacing them. Deploy and `wrangler dev`
          // never read this file. Mirrored in bracemark-extractor.
          compatibilityFlags: ['enable_nodejs_inspector_module'],
          // Surfaced to the worker as plain-JSON env bindings so the setup file
          // can apply them. Each is a D1Migration[] of { name, queries }.
          bindings: {
            DIRECTORY_MIGRATIONS: directoryMigrations,
            ACCOUNTS_MIGRATIONS: accountsMigrations,
            SESSIONS_MIGRATIONS: sessionsMigrations,
            ...secrets,
          },
        },
      }),
    ],
  };
});
