import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';

import {
  dataMoveCommitEndpoint,
  type DataMoveCommitResponse,
  dataMoveNextEndpoint,
  type DataMoveNextResponse,
  dataMoveOpenEndpoint,
  type DataMoveOpenResponse,
  dataMovePrepareEndpoint,
  type DataMovePrepareResponse,
  dataMoveSettleEndpoint,
  type DataMoveSettleResponse,
  dataMoveSignEndpoint,
  type DataMoveSignResponse,
  type DataMoveStatus,
  dataMoveStatusEndpoint,
} from '@stxapps/shared';

import type { AppEnv } from '../lib/env';
import { requireAuth } from '../middleware/auth';
import { rateLimit, userRateLimitKey } from '../middleware/rate-limit';
import {
  commitMove,
  moveStatus,
  nextMovePaths,
  openMove,
  prepareMove,
  settleMove,
  signMove,
} from '../services/data-move';

// The copy after a key rotation (services/data-move.ts; the contract says what each call
// is for, @stxapps/shared data/data-move.ts). The rotation itself is an auth route,
// because it changes the account's keys; these only move files, so the session is guard
// enough, as it is for a sync. The session names the epoch being copied INTO, and the
// rotation's own row the one it is copied from, so no request can name either.
//
// The two that write or hand out grants carry the `tight` tier, as files/sign and
// ops/commit do.
export const dataMoveRoutes = new Hono<AppEnv>()
  .use(dataMovePrepareEndpoint.path, requireAuth)
  .use(dataMoveStatusEndpoint.path, requireAuth)
  .use(dataMoveNextEndpoint.path, requireAuth)
  .use(dataMoveSignEndpoint.path, requireAuth)
  .use(dataMoveSettleEndpoint.path, requireAuth)
  .use(dataMoveCommitEndpoint.path, requireAuth)
  .use(dataMoveOpenEndpoint.path, requireAuth)
  .post(
    dataMovePrepareEndpoint.path,
    zValidator('json', dataMovePrepareEndpoint.request),
    async (c) => {
      const body: DataMovePrepareResponse = await prepareMove(c.env, c.get('session'));
      return c.json(body);
    },
  )
  .get(dataMoveStatusEndpoint.path, async (c) => {
    const body: DataMoveStatus = await moveStatus(c.env, c.get('session'));
    return c.json(body);
  })
  .post(dataMoveNextEndpoint.path, zValidator('json', dataMoveNextEndpoint.request), async (c) => {
    const body: DataMoveNextResponse = await nextMovePaths(
      c.env,
      c.get('session'),
      c.req.valid('json'),
    );
    return c.json(body);
  })
  .post(
    dataMoveSignEndpoint.path,
    rateLimit('tight', userRateLimitKey),
    zValidator('json', dataMoveSignEndpoint.request),
    async (c) => {
      const body: DataMoveSignResponse = await signMove(
        c.env,
        c.get('session'),
        c.req.valid('json'),
        c.req.url,
      );
      return c.json(body);
    },
  )
  .post(
    dataMoveSettleEndpoint.path,
    zValidator('json', dataMoveSettleEndpoint.request),
    async (c) => {
      const body: DataMoveSettleResponse = await settleMove(
        c.env,
        c.get('session'),
        c.req.valid('json').files,
      );
      return c.json(body);
    },
  )
  .post(
    dataMoveCommitEndpoint.path,
    rateLimit('tight', userRateLimitKey),
    zValidator('json', dataMoveCommitEndpoint.request),
    async (c) => {
      const body: DataMoveCommitResponse = await commitMove(
        c.env,
        c.get('session'),
        c.req.valid('json').files,
      );
      return c.json(body);
    },
  )
  .post(dataMoveOpenEndpoint.path, zValidator('json', dataMoveOpenEndpoint.request), async (c) => {
    const body: DataMoveOpenResponse = await openMove(
      c.env,
      c.get('session'),
      c.req.valid('json').acceptUnreadable,
    );
    return c.json(body);
  });
