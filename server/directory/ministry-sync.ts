/**
 * Ministry directories from the RCCG directory API (docs/05 §2 "Ministry directories", 06 D-67):
 * CRM, with RCF and RCCF under it. They sit beside the church hierarchy, not inside it: their own
 * releases (CRM.1, CRM.2…), their own kinds of unit, and units identified by a code.
 *
 * Each release is one whole tree, so a sync reads the latest release's tree and makes the copy
 * match it in one transaction. A unit the tree no longer lists is switched off, never deleted:
 * applications may point at it. A failed download or check changes nothing, and is recorded as a
 * short code (a key without the ministry's scope is `api_forbidden`). The parish directory's sync
 * neither waits on this one nor fails with it.
 */
import { cleanName } from '../../src/shared/directory';
import type { Db, Queryable } from '../db';
import { DirectoryApiError, type ApiMinistryUnit, type DirectoryApi, type DirectoryNamespace } from './api';
import { SyncError } from './api-sync';
import { inTransaction } from './store';

/** The ministries kept in step with the provider. */
export const MINISTRIES = ['crm'] as const;

const MINISTRY_LOCK = 7_310_017; // pg_advisory_xact_lock key for ministry syncs
const BATCH = 500;

type ChainLink = { code: string; name: string; kind: string };
type Row = { code: string; name: string; kind: string; parent_code: string | null; chain: ChainLink[] };
type Stored = Row & { status: string };

export type MinistryCounts = { created: number; updated: number; moved: number; deactivated: number; reactivated: number; unchanged: number };
export type MinistrySyncResult =
  | { status: 'current'; ministry: string; release: string | null }
  | { status: 'applied'; ministry: string; release: string; counts: MinistryCounts }
  | { status: 'failed'; ministry: string; error: string };

export type MinistryState = {
  namespace: DirectoryNamespace;
  ministry: string;
  releaseVersion: string | null;
  effectiveFrom: string | null;
  checkedAt: string | null;
  syncedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  failures: number;
};

const iso = (value: string | Date | null) => (value ? new Date(value).toISOString() : null);

export async function ministryState(db: Queryable, namespace: DirectoryNamespace, ministry: string): Promise<MinistryState | null> {
  const { rows } = await db.query<{
    release_version: string | null;
    effective_from: string | Date | null;
    checked_at: string | Date | null;
    synced_at: string | Date | null;
    last_error: string | null;
    last_error_at: string | Date | null;
    failures: number;
  }>(`select * from ministry_sync where namespace = $1 and ministry = $2`, [namespace, ministry]);
  const row = rows[0];
  if (!row) return null;
  return {
    namespace,
    ministry,
    releaseVersion: row.release_version,
    effectiveFrom: iso(row.effective_from),
    checkedAt: iso(row.checked_at),
    syncedAt: iso(row.synced_at),
    lastError: row.last_error,
    lastErrorAt: iso(row.last_error_at),
    failures: row.failures,
  };
}

/** The provider's flat list as rows, each with the chain above it. Parents come first in the list. */
function rowsOf(units: ApiMinistryUnit[]): Row[] {
  const byCode = new Map<string, Row>();
  for (const unit of units) {
    if (byCode.has(unit.code)) throw new SyncError('duplicate_code', 'The ministry tree lists a code twice');
    const name = cleanName(unit.name);
    if (!name) throw new SyncError('bad_name', 'A ministry unit’s name is empty once cleaned');
    const parent = unit.parentCode === null ? null : byCode.get(unit.parentCode);
    const chain = parent ? [...parent.chain, { code: parent.code, name: parent.name, kind: parent.kind }] : [];
    byCode.set(unit.code, { code: unit.code, name, kind: unit.kind, parent_code: unit.parentCode, chain });
  }
  return [...byCode.values()];
}

const chainKey = (chain: ChainLink[]) => chain.map((link) => `${link.code}|${link.name}|${link.kind}`).join('>');

function changeOf(before: Stored | undefined, after: Row): keyof MinistryCounts {
  if (!before) return 'created';
  if (before.status !== 'active') return 'reactivated';
  if (before.parent_code !== after.parent_code) return 'moved';
  if (before.name !== after.name || before.kind !== after.kind || chainKey(before.chain) !== chainKey(after.chain)) return 'updated';
  return 'unchanged';
}

async function write(connection: Queryable, target: { namespace: DirectoryNamespace; ministry: string; release: string }, rows: Row[]): Promise<MinistryCounts> {
  const { namespace, ministry, release } = target;
  const stored = await connection.query<Stored>(
    `select code, name, kind, parent_code, chain, status::text as status from ministry_units where namespace = $1 and ministry = $2`,
    [namespace, ministry],
  );
  const before = new Map(stored.rows.map((row) => [row.code, row]));
  const counts: MinistryCounts = { created: 0, updated: 0, moved: 0, deactivated: 0, reactivated: 0, unchanged: 0 };
  const changed: Row[] = [];
  for (const row of rows) {
    const change = changeOf(before.get(row.code), row);
    counts[change]++;
    if (change !== 'unchanged') changed.push(row);
  }
  for (let start = 0; start < changed.length; start += BATCH) {
    await connection.query(
      `insert into ministry_units (namespace, ministry, code, kind, name, parent_code, chain, status, release_version)
       select $1, $2, r.code, r.kind, r.name, r.parent_code, r.chain, 'active', $3
         from jsonb_to_recordset($4::jsonb) as r(code text, kind text, name text, parent_code text, chain jsonb)
       on conflict (namespace, ministry, code) do update
          set kind = excluded.kind, name = excluded.name, parent_code = excluded.parent_code, chain = excluded.chain,
              status = 'active', release_version = excluded.release_version, updated_at = now()`,
      [namespace, ministry, release, JSON.stringify(changed.slice(start, start + BATCH))],
    );
  }
  const listed = new Set(rows.map((row) => row.code));
  const gone = stored.rows.filter((row) => row.status === 'active' && !listed.has(row.code)).map((row) => row.code);
  counts.deactivated = gone.length;
  for (let start = 0; start < gone.length; start += BATCH) {
    await connection.query(
      `update ministry_units set status = 'inactive', updated_at = now()
        where namespace = $1 and ministry = $2 and code in (select jsonb_array_elements_text($3::jsonb))`,
      [namespace, ministry, JSON.stringify(gone.slice(start, start + BATCH))],
    );
  }
  return counts;
}

const errorCode = (error: unknown): string => (error instanceof DirectoryApiError ? `api_${error.kind}` : error instanceof SyncError ? error.code : 'internal');

/**
 * Brings one ministry's directory up to the provider's latest release. `current` when nothing
 * changed, `applied` with counts after writing a new release, `failed` with a short code otherwise:
 * then nothing was changed and the last good copy stays in use.
 */
export async function syncMinistry(db: Db, api: DirectoryApi, ministry: string): Promise<MinistrySyncResult> {
  const { namespace } = api;
  try {
    const latest = await api.ministryRelease(ministry);
    const state = await ministryState(db, namespace, ministry);
    // The provider has nothing published where a release was in use: a fault to report, not a confirmation.
    if (!latest && state?.releaseVersion) throw new SyncError('release_missing', 'The ministry no longer has a published release');
    if (!latest || (state?.releaseVersion === latest.versionCode && state.syncedAt)) {
      await db.query(
        `insert into ministry_sync (namespace, ministry, checked_at) values ($1, $2, now())
         on conflict (namespace, ministry) do update set checked_at = now(), failures = 0, last_error = null, last_error_at = null, updated_at = now()`,
        [namespace, ministry],
      );
      return { status: 'current', ministry, release: latest?.versionCode ?? state?.releaseVersion ?? null };
    }

    const tree = await api.ministryTree(ministry, latest.versionCode);
    if (tree.versionCode !== latest.versionCode) throw new SyncError('release_changed', 'The ministry tree is not the release that was asked for');
    const rows = rowsOf(tree.units);
    // A tree of only its root is not a directory: far likelier a fault than every unit removed at once.
    if (rows.length < 2) throw new SyncError('empty_release', 'The latest ministry release lists no units');

    const counts = await inTransaction(db, async (connection) => {
      await connection.query(`select pg_advisory_xact_lock(${MINISTRY_LOCK})`);
      // Two runs can overlap (the schedule and "check now"): the one holding the earlier release must not undo the later.
      const held = await connection.query<{ release_sequence: number | null }>(`select release_sequence from ministry_sync where namespace = $1 and ministry = $2`, [namespace, ministry]);
      if ((held.rows[0]?.release_sequence ?? -1) > latest.sequence) return null;
      const written = await write(connection, { namespace, ministry, release: latest.versionCode }, rows);
      await connection.query(
        `insert into ministry_sync (namespace, ministry, release_version, release_sequence, effective_from, checked_at, synced_at)
         values ($1, $2, $3, $4, $5, now(), now())
         on conflict (namespace, ministry) do update
            set release_version = excluded.release_version, release_sequence = excluded.release_sequence,
                effective_from = excluded.effective_from, checked_at = now(),
                synced_at = now(), last_error = null, last_error_at = null, failures = 0, updated_at = now()`,
        [namespace, ministry, latest.versionCode, latest.sequence, latest.effectiveFrom],
      );
      return written;
    });
    if (!counts) return { status: 'current', ministry, release: (await ministryState(db, namespace, ministry))?.releaseVersion ?? null };
    return { status: 'applied', ministry, release: latest.versionCode, counts };
  } catch (error) {
    const code = errorCode(error);
    await db
      .query(
        `insert into ministry_sync (namespace, ministry, last_error, last_error_at, failures) values ($1, $2, $3, now(), 1)
         on conflict (namespace, ministry) do update
            set last_error = excluded.last_error, last_error_at = now(), failures = ministry_sync.failures + 1, updated_at = now()`,
        [namespace, ministry, code],
      )
      .catch(() => undefined);
    return { status: 'failed', ministry, error: code };
  }
}
