import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../test-helpers';
import { createDirectoryApi, type DirectoryApi } from './api';
import { syncDirectory } from './api-sync';
import { ministryState, syncMinistry } from './ministry-sync';
import { BASE_RELEASE, fakeDirectoryApi, type FakeDirectoryApi, type FakeMinistryRelease } from './test-api';

const KEY = 'fake-sync-key-0123456789-SECRET';
const NAMESPACE = 'rccg-org:sandbox';
let ctx: TestContext;
let fake: FakeDirectoryApi;
let api: DirectoryApi;

const CRM_1: FakeMinistryRelease = {
  versionCode: 'CRM.1',
  sequence: 1,
  effectiveFrom: '2026-11-01T23:00:00Z',
  tree: {
    code: 'crm',
    name: 'Christ the Redeemer’s Ministries',
    kind: 'ministry',
    children: [
      {
        code: 'rcf',
        name: 'RCF',
        kind: 'branch',
        children: [
          {
            code: 'rcf-region-1',
            name: 'Region 1',
            kind: 'region',
            children: [
              {
                code: 'rcf-lagos',
                name: 'Lagos',
                kind: 'zone',
                children: [
                  { code: 'rcf-university-of-lagos', name: 'RCF University of Lagos', kind: 'chapter' },
                  { code: 'rcf-yabatech', name: 'RCF  Yaba College of Technology ', kind: 'chapter' },
                ],
              },
              { code: 'rcf-ogun', name: 'Ogun', kind: 'zone', children: [{ code: 'rcf-funaab', name: 'RCF FUNAAB', kind: 'chapter' }] },
            ],
          },
        ],
      },
      { code: 'rccf', name: 'RCCF', kind: 'branch', children: [{ code: 'rccf-lagos', name: 'Lagos', kind: 'zone' }] },
    ],
  },
};

/** CRM.2: a chapter renamed, one moved to another zone, one removed, one added. */
const CRM_2: FakeMinistryRelease = {
  versionCode: 'CRM.2',
  sequence: 2,
  effectiveFrom: '2026-12-01T23:00:00Z',
  tree: {
    ...CRM_1.tree,
    children: [
      {
        code: 'rcf',
        name: 'RCF',
        kind: 'branch',
        children: [
          {
            code: 'rcf-region-1',
            name: 'Region 1',
            kind: 'region',
            children: [
              { code: 'rcf-lagos', name: 'Lagos', kind: 'zone', children: [{ code: 'rcf-university-of-lagos', name: 'RCF UNILAG', kind: 'chapter' }] },
              {
                code: 'rcf-ogun',
                name: 'Ogun',
                kind: 'zone',
                children: [
                  { code: 'rcf-yabatech', name: 'RCF Yaba College of Technology', kind: 'chapter' },
                  { code: 'rcf-oou', name: 'RCF Olabisi Onabanjo University', kind: 'chapter' },
                ],
              },
            ],
          },
        ],
      },
      { code: 'rccf', name: 'RCCF', kind: 'branch', children: [{ code: 'rccf-lagos', name: 'Lagos', kind: 'zone' }] },
    ],
  },
};

function provider(crm: FakeMinistryRelease[] | null) {
  fake = fakeDirectoryApi({ key: KEY, releases: [BASE_RELEASE], ministries: crm ? { crm } : undefined });
  api = createDirectoryApi({ env: 'sandbox', key: KEY, fetch: fake.fetch, sleep: async () => {} });
}

beforeEach(async () => {
  ctx = await createTestContext();
  provider([CRM_1]);
});
afterEach(async () => {
  await ctx.close();
});

const unit = async (code: string) =>
  (
    await ctx.db.query<{ id: string; name: string; kind: string; parent_code: string | null; status: string; chain: { code: string; name: string; kind: string }[] }>(
      `select id, name, kind, parent_code, status::text as status, chain from ministry_units where namespace = $1 and ministry = 'crm' and code = $2`,
      [NAMESPACE, code],
    )
  ).rows[0];
const total = async () => (await ctx.db.query<{ n: number; active: number }>(`select count(*)::int as n, count(*) filter (where status = 'active')::int as active from ministry_units`)).rows[0]!;

describe('syncing a ministry directory (CRM) from the RCCG directory API', () => {
  it('stores the whole tree, each unit by its code with the chain above it', async () => {
    const result = await syncMinistry(ctx.db, api, 'crm');
    expect(result).toEqual({ status: 'applied', ministry: 'crm', release: 'CRM.1', counts: { created: 10, updated: 0, moved: 0, deactivated: 0, reactivated: 0, unchanged: 0 } });
    expect(await total()).toEqual({ n: 10, active: 10 });
    expect(await unit('crm')).toMatchObject({ kind: 'ministry', parent_code: null, chain: [] });
    expect(await unit('rcf-university-of-lagos')).toMatchObject({
      name: 'RCF University of Lagos',
      kind: 'chapter',
      parent_code: 'rcf-lagos',
      status: 'active',
      chain: [
        { code: 'crm', name: "Christ the Redeemer's Ministries", kind: 'ministry' }, // tidied as parish names are: a plain apostrophe
        { code: 'rcf', name: 'RCF', kind: 'branch' },
        { code: 'rcf-region-1', name: 'Region 1', kind: 'region' },
        { code: 'rcf-lagos', name: 'Lagos', kind: 'zone' },
      ],
    });
    // Names are tidied (spaces, apostrophes), never rewritten.
    expect((await unit('rcf-yabatech'))!.name).toBe('RCF Yaba College of Technology');
    expect(await ministryState(ctx.db, NAMESPACE, 'crm')).toMatchObject({ releaseVersion: 'CRM.1', failures: 0, lastError: null });
  });

  it('asks only for the latest release when nothing changed', async () => {
    await syncMinistry(ctx.db, api, 'crm');
    fake.calls.length = 0;
    expect(await syncMinistry(ctx.db, api, 'crm')).toEqual({ status: 'current', ministry: 'crm', release: 'CRM.1' });
    expect(fake.calls).toEqual(['/ministries/crm/releases/latest']);
    expect(await total()).toEqual({ n: 10, active: 10 });
  });

  it('applies a new release: renames, moves and additions, and a removed unit is kept but no longer offered', async () => {
    await syncMinistry(ctx.db, api, 'crm');
    const before = { unilag: await unit('rcf-university-of-lagos'), funaab: await unit('rcf-funaab') };
    provider([CRM_1, CRM_2]);
    const result = await syncMinistry(ctx.db, api, 'crm');
    expect(result).toMatchObject({ status: 'applied', release: 'CRM.2', counts: { created: 1, updated: 1, moved: 1, deactivated: 1, unchanged: 7 } });
    expect(await unit('rcf-university-of-lagos')).toMatchObject({ id: before.unilag!.id, name: 'RCF UNILAG' });
    expect(await unit('rcf-yabatech')).toMatchObject({ parent_code: 'rcf-ogun', chain: expect.arrayContaining([{ code: 'rcf-ogun', name: 'Ogun', kind: 'zone' }]) });
    expect(await unit('rcf-oou')).toMatchObject({ status: 'active', kind: 'chapter' });
    // Applications may point at it: the row stays, switched off.
    expect(await unit('rcf-funaab')).toMatchObject({ id: before.funaab!.id, status: 'inactive' });

    // It comes back in a later release: the same row, in use again.
    provider([CRM_1, CRM_2, { ...CRM_1, versionCode: 'CRM.3', sequence: 3 }]);
    expect(await syncMinistry(ctx.db, api, 'crm')).toMatchObject({ status: 'applied', release: 'CRM.3', counts: { reactivated: 1 } });
    expect(await unit('rcf-funaab')).toMatchObject({ id: before.funaab!.id, status: 'active' });
  });

  it('records a key without the ministry’s scope and stores nothing, leaving the parish directory alone', async () => {
    provider(null);
    expect(await syncDirectory(ctx.db, api)).toMatchObject({ status: 'applied' });
    expect(await syncMinistry(ctx.db, api, 'crm')).toEqual({ status: 'failed', ministry: 'crm', error: 'api_forbidden' });
    expect(await total()).toEqual({ n: 0, active: 0 });
    expect(await ministryState(ctx.db, NAMESPACE, 'crm')).toMatchObject({ releaseVersion: null, lastError: 'api_forbidden', failures: 1 });
    expect((await ctx.db.query(`select last_error, failures from directory_sync where namespace = $1`, [NAMESPACE])).rows[0]).toEqual({ last_error: null, failures: 0 });
  });

  it('keeps a kind the site has not seen before (the provider adds one)', async () => {
    provider([{ ...CRM_1, tree: { ...CRM_1.tree, children: [{ code: 'rcf-cell-1', name: 'Cell 1', kind: 'cell' }] } }]);
    expect(await syncMinistry(ctx.db, api, 'crm')).toMatchObject({ status: 'applied', counts: { created: 2 } });
    expect(await unit('rcf-cell-1')).toMatchObject({ kind: 'cell', status: 'active' });
  });

  it('changes nothing when the answer is not the release asked for, repeats a code, or is empty', async () => {
    await syncMinistry(ctx.db, api, 'crm');
    const good = await total();
    const failing = async (release: FakeMinistryRelease, mutate?: () => void) => {
      provider([CRM_1, release]);
      mutate?.();
      const result = await syncMinistry(ctx.db, api, 'crm');
      expect(await total()).toEqual(good);
      expect((await ministryState(ctx.db, NAMESPACE, 'crm'))!.releaseVersion).toBe('CRM.1');
      return result;
    };
    const twice = { ...CRM_2, tree: { ...CRM_2.tree, children: [...CRM_2.tree.children!, { code: 'rcf', name: 'RCF again', kind: 'branch' }] } };
    expect(await failing(twice)).toMatchObject({ status: 'failed', error: 'duplicate_code' });
    expect(await failing({ ...CRM_2, tree: { code: 'crm', name: 'CRM', kind: 'ministry' } })).toMatchObject({ status: 'failed', error: 'empty_release' });
    // The tree endpoint answers for another release than the one named as latest.
    const other = await failing(CRM_2, () => {
      const real = fake.fetch;
      fake.fetch = async (input, init) => real(String(input).replace('/releases/CRM.2/tree', '/releases/CRM.1/tree'), init);
      api = createDirectoryApi({ env: 'sandbox', key: KEY, fetch: (input, init) => fake.fetch(input, init), sleep: async () => {} });
    });
    expect(other).toMatchObject({ status: 'failed', error: 'release_changed' });
    expect((await ministryState(ctx.db, NAMESPACE, 'crm'))!.failures).toBe(3);
  });

  it('rebuilds the chain of everything under a renamed unit', async () => {
    await syncMinistry(ctx.db, api, 'crm');
    const renamed = JSON.parse(JSON.stringify(CRM_1.tree).replace('"name":"Lagos","kind":"zone","children":[{"code":"rcf-university', '"name":"Lagos Mainland","kind":"zone","children":[{"code":"rcf-university')) as FakeMinistryRelease['tree'];
    provider([CRM_1, { ...CRM_1, versionCode: 'CRM.2', sequence: 2, tree: renamed }]);
    // The zone and its two chapters: three rows change, nothing moves.
    expect(await syncMinistry(ctx.db, api, 'crm')).toMatchObject({ status: 'applied', counts: { updated: 3, moved: 0, unchanged: 7 } });
    expect((await unit('rcf-university-of-lagos'))!.chain.at(-1)).toEqual({ code: 'rcf-lagos', name: 'Lagos Mainland', kind: 'zone' });
  });

  it('treats a release that disappears as a fault, and never goes back to an earlier release', async () => {
    provider([CRM_1, CRM_2]);
    await syncMinistry(ctx.db, api, 'crm');
    const good = await total();
    fake.ministries.crm = [];
    expect(await syncMinistry(ctx.db, api, 'crm')).toEqual({ status: 'failed', ministry: 'crm', error: 'release_missing' });
    // The provider names an earlier release as its latest (or an overlapping run still holds it).
    fake.ministries.crm = [CRM_1];
    expect(await syncMinistry(ctx.db, api, 'crm')).toEqual({ status: 'current', ministry: 'crm', release: 'CRM.2' });
    expect(await total()).toEqual(good);
    expect(await unit('rcf-oou')).toMatchObject({ status: 'active' });
  });

  it('never stores the key', async () => {
    await syncMinistry(ctx.db, api, 'crm');
    fake.ministryScopes = [];
    await syncMinistry(ctx.db, api, 'crm');
    const stored = await ctx.db.query<{ everything: string }>(
      `select (select coalesce(string_agg(t::text, ' '), '') from ministry_sync t) || (select coalesce(string_agg(t::text, ' '), '') from ministry_units t) as everything`,
    );
    expect(stored.rows[0]!.everything).not.toContain(KEY);
    expect(fake.seen.every((request) => !request.url.includes(KEY))).toBe(true);
  });
});

describe('the worker’s sync job and the admin status', () => {
  const log = () => {
    const lines: string[] = [];
    return { lines, info: (line: string) => void lines.push(line), warn: (line: string) => void lines.push(line) };
  };

  it('syncs CRM after the parish directory, and stays quiet about a key without its scope', async () => {
    const { runDirectorySync } = await import('./api-jobs');
    const services = { ...ctx.services, directory: api };
    const first = log();
    await runDirectorySync(services, first);
    expect(first.lines).toEqual([expect.stringMatching(/^Directory synced to release SANDBOX\.1/), 'Ministry directory crm synced to release CRM.1: +10 ~0 -0']);

    // The scope is withdrawn: recorded, parishes carry on, and no warning every interval.
    fake.ministryScopes = [];
    const second = log();
    await runDirectorySync(services, second);
    expect(second.lines).toEqual([]);
    expect(await ministryState(ctx.db, NAMESPACE, 'crm')).toMatchObject({ releaseVersion: 'CRM.1', lastError: 'api_forbidden' });
    expect(await total()).toEqual({ n: 10, active: 10 });

    // Any other failure is logged as a code.
    fake.ministryScopes = ['crm'];
    fake.ministries.crm = [CRM_1, { ...CRM_2, tree: { code: 'crm', name: 'CRM', kind: 'ministry' } }];
    const third = log();
    await runDirectorySync(services, third);
    expect(third.lines).toEqual(['Ministry directory crm sync failed (empty_release); the last good copy stays in use']);
    expect(third.lines.join(' ')).not.toContain(KEY);

    // The provider is not answering at all: the parish check says so, and CRM isn't tried on top of it.
    fake.failures.push({ network: 'refused' }, { network: 'refused' }, { network: 'refused' }, { network: 'refused' });
    fake.calls.length = 0;
    const fourth = log();
    await runDirectorySync(services, fourth);
    expect(fourth.lines).toEqual(['Directory sync failed (api_network); the last good state stays in use']);
    expect(fake.calls.some((call) => call.startsWith('/ministries/'))).toBe(false);
  });
});
