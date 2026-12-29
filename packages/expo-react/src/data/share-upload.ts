// The iOS share sheet (docs/share-sheet.md): the best-effort
// encrypt + PUT the extension fires AFTER the outbox write. The outbox stays
// the record of truth — this path may fail at any step (offline, no mirrored
// session, quota-denied sign) and nothing is lost: the main app drains the same
// draft through the real write edge on next open and re-uploads under the same
// ids (idempotent by construction — LWW converges, no duplicate). What the
// upload buys is cross-device/web freshness: another client sees the link
// without waiting for the phone app to be reopened.
//
// Deliberately DB-free: the extension process must never open the app's sqlite
// (share-store's header), so the entities are built from the draft alone and
// pushed straight through the sync contract — encryptEntity (the blob
// frame, bound to each entity's path) → files/sign → PUT → ops/commit, the same three round trips as one
// engine put-chunk, minus the store bookkeeping.
//
// The draft's NEW LISTS and NEW TAGS upload too — the sheet mints their ranks
// from its taxonomy precisely so this path can build the complete entity set
// from the draft alone (a stale-snapshot rank can only tie, broken by id in the
// sort — share-store's header). That's the point of the upload: another device
// sees the link IN its new list WITH its new tag chips without waiting for the
// phone app to be reopened. Rank is required on the draft, so there is no
// partial-entity case to handle here. The drain later keeps what it finds already
// synced, and writes whatever this didn't deliver with the same ids and ranks
// (applyShareDraft).

import { encryptEntity } from '@stxapps/expo-crypto';
import {
  type ApiClient,
  cleanTitle,
  type Extraction,
  EXTRACTIONS_PREFIX,
  extractionSchema,
  filesSignEndpoint,
  type Link,
  LINKS_PREFIX,
  linkSchema,
  type List,
  LISTS_PREFIX,
  listSchema,
  opsCommitEndpoint,
  pathFromId,
  type Tag,
  TAGS_PREFIX,
  tagSchema,
  utf8,
} from '@stxapps/shared';

import { putBlob } from '../sync/r2';
import type { ShareDraft } from './share-store';

// What the upload needs — a slice of the engine's SyncDeps (no username: the
// store-side bookkeeping that needs it doesn't run here; the api's bearer token
// scopes the account server-side).
export interface ShareUploadDeps {
  encryptionKey: Uint8Array;
  api: ApiClient;
}

// One entity ready to encrypt: its R2 path + the pathless plaintext blob.
export interface DraftEntity {
  path: string;
  entity: Link | Extraction | List | Tag;
}

// Build the uploadable entities from a draft — the extension-side twin of
// share-store's applyShareDraft, minus everything that needs the store (the
// deleted-list fallback: an uploaded `listId` that no longer exists is
// moved to the inbox when the app drains the draft). Pure, so it's spec-able; `now` is injected
// for the same reason. New lists/tags carry a sheet-minted rank (header) and
// `parentId` pinned null, the editors' top-level-only create. Taxonomy entities
// go first so the batch commits referenced-before-referencing. The share-payload
// title seeds the provisional extraction title, never `customTitle` — same rule
// as the drain.
export function buildDraftEntities(draft: ShareDraft, now: number): DraftEntity[] {
  const entities: DraftEntity[] = [];

  for (const newList of draft.newLists) {
    const list: List = {
      id: newList.id,
      name: newList.name,
      parentId: null,
      rank: newList.rank,
      createdAt: now,
      updatedAt: now,
    };
    if (!listSchema.safeParse(list).success) {
      throw new Error(`buildDraftEntities: invalid list ${newList.id}`);
    }
    entities.push({ path: pathFromId(newList.id, LISTS_PREFIX), entity: list });
  }

  for (const newTag of draft.newTags) {
    const tag: Tag = {
      id: newTag.id,
      name: newTag.name,
      parentId: null,
      rank: newTag.rank,
      createdAt: now,
      updatedAt: now,
    };
    if (!tagSchema.safeParse(tag).success) {
      throw new Error(`buildDraftEntities: invalid tag ${newTag.id}`);
    }
    entities.push({ path: pathFromId(newTag.id, TAGS_PREFIX), entity: tag });
  }

  const link: Link = {
    url: draft.url,
    listId: draft.listId,
    tagIds: draft.tagIds,
    // The drain's dates, so both write the same link (share-store's applyShareDraft).
    createdAt: draft.sharedAt,
    updatedAt: draft.sharedAt,
  };
  if (!linkSchema.safeParse(link).success) {
    throw new Error(`buildDraftEntities: invalid link ${draft.id}`);
  }
  entities.push({ path: pathFromId(draft.id, LINKS_PREFIX), entity: link });

  const title = cleanTitle(draft.title);
  if (title !== undefined) {
    const extraction: Extraction = {
      id: draft.id,
      title,
      facets: {},
      createdAt: now,
      updatedAt: now,
    };
    if (!extractionSchema.safeParse(extraction).success) {
      throw new Error(`buildDraftEntities: invalid extraction ${draft.id}`);
    }
    entities.push({ path: pathFromId(draft.id, EXTRACTIONS_PREFIX), entity: extraction });
  }

  return entities;
}

// Encrypt and push one draft's entities: sign → PUT → commit, all-or-throw (a
// missing signed URL — e.g. quota-denied — fails the whole upload rather than
// committing a partial entity set; the drain retries through the real edge,
// where quota surfaces properly). No retry wrapper: the extension process
// has at most ~30 s past the ✓ (docs/share-sheet.md, _the upload outlives the sheet_), and
// the durable fallback IS the retry.
export async function uploadShareDraft(deps: ShareUploadDeps, draft: ShareDraft): Promise<void> {
  const entities = buildDraftEntities(draft, Date.now());
  const blobs = await Promise.all(
    entities.map(async ({ path, entity }) => ({
      path,
      blob: await encryptEntity(deps.encryptionKey, utf8(JSON.stringify(entity)), path),
    })),
  );

  const paths = blobs.map((b) => b.path);
  // The blob route, as the engines ask for it (sync/engine.ts signPaths); an api
  // that predates it answers with presigns, which need no header.
  const { urls } = await deps.api.call(filesSignEndpoint, { op: 'put', paths, via: 'api' });
  const signedByPath = new Map(urls.map((u) => [u.path, u]));
  // Each PUT's upload receipt, which the commit carries back so the server records
  // the op without asking R2 again (docs/local-first-sync.md, _upload receipts_);
  // a PUT answered with none commits without one, checked against R2 as before.
  const receipts = new Map<string, string>();
  for (const { path, blob } of blobs) {
    const signed = signedByPath.get(path);
    if (!signed) throw new Error(`uploadShareDraft: no signed URL for ${path}`);
    const receipt = await putBlob(signed.url, blob, signed.authorization);
    if (receipt) receipts.set(path, receipt);
  }

  await deps.api.call(opsCommitEndpoint, {
    ops: paths.map((path) => {
      const receipt = receipts.get(path);
      return receipt ? { op: 'put' as const, path, receipt } : { op: 'put' as const, path };
    }),
  });
}
