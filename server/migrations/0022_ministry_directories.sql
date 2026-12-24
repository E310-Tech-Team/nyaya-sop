-- Ministry directories from the RCCG directory API (06 D-67): CRM, with RCF and RCCF under it.
-- They are separate from the church hierarchy: their own releases, their own kinds of unit
-- (ministry, branch, region, zone, chapter), and units identified by a code, not a UUID. Additive:
-- nothing reads these tables yet, so the release before this one runs on the migrated database
-- unchanged. Directory names and codes only, never applicant data.
create table ministry_units (
  id               uuid primary key default gen_random_uuid(),
  namespace        text not null check (namespace in ('rccg-org:production', 'rccg-org:sandbox')),
  ministry         text not null check (ministry ~ '^[a-z][a-z0-9-]{0,39}$'),
  code             text not null check (char_length(code) between 1 and 120),
  -- Text, not an enum: a kind the provider adds later is stored, not refused.
  kind             text not null check (kind ~ '^[a-z][a-z0-9_-]{0,39}$'),
  name             text not null check (char_length(name) between 1 and 200),
  parent_code      text check (char_length(parent_code) between 1 and 120),
  -- The units above this one, from the top down: [{ code, name, kind }]. Rebuilt on every sync.
  chain            jsonb not null default '[]',
  -- A unit a release no longer lists is switched off, never deleted: applications may point at it.
  status           directory_status not null default 'active' check (status <> 'merged'),
  release_version  text not null check (char_length(release_version) between 1 and 50),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (namespace, ministry, code)
);
create index ministry_units_parent_idx on ministry_units (namespace, ministry, parent_code);

create table ministry_sync (
  namespace        text not null check (namespace in ('rccg-org:production', 'rccg-org:sandbox')),
  ministry         text not null check (ministry ~ '^[a-z][a-z0-9-]{0,39}$'),
  release_version  text check (char_length(release_version) between 1 and 50),
  -- The provider's running number for the release: a sync never replaces a later one with an earlier one.
  release_sequence integer check (release_sequence >= 0),
  effective_from   timestamptz,
  checked_at       timestamptz,
  synced_at        timestamptz,
  last_error       text check (last_error ~ '^[a-z]+(_[a-z]+)*$' and char_length(last_error) <= 40),
  last_error_at    timestamptz,
  failures         integer not null default 0 check (failures >= 0),
  updated_at       timestamptz not null default now(),
  primary key (namespace, ministry)
);
