begin;

set local standard_conforming_strings = on;

set local lock_timeout = '10s';

select pg_advisory_xact_lock(hashtext('facetdb:login:facetdb_worker'));

lock table "public"."listings" in access exclusive mode;

do $fdb$
begin
  if pg_catalog.to_regclass('"facetdb"."listings_answers"') is not null
     and (exists (select 1 from pg_catalog.unnest(array['is_scam', 'is_scam_probability', 'facetdb_status', 'facetdb_updated_at', 'facetdb_reviewed']::text[]) as c(name)
                   where not exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and a.attnum > 0 and not a.attisdropped and a.attname = c.name))
          or pg_catalog.obj_description(pg_catalog.to_regclass('"facetdb"."listings_answers"'), 'pg_class') is distinct from 'facetdb side table of "public"."listings"'
          or not coalesce((select c.relrowsecurity from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass('"facetdb"."listings_answers"')), false)
          or (select count(*) from pg_catalog.pg_policy p
                  where p.polrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and p.polname in ('facetdb_side_reads', 'facetdb_side_workers')) < 2
          or not coalesce(pg_catalog.obj_description(pg_catalog.to_regclass('"public"."listings_with_answers"'), 'pg_class') = 'facetdb'
          and (select c.reloptions from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass('"public"."listings_with_answers"')) @> array['security_invoker=true']::text[]
          and array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings_with_answers"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
            = array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
              || array(select pg_catalog.format('%I %s %s', c.name, a.atttypid, a.atttypmod) from pg_catalog.unnest(array['is_scam', 'is_scam_probability', 'facetdb_status', 'facetdb_updated_at', 'facetdb_reviewed']::text[]) with ordinality as c(name, n)
                         left join pg_catalog.pg_attribute a on a.attrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and a.attnum > 0 and not a.attisdropped and a.attname = c.name
                        order by c.n), false)) then
    lock table "facetdb"."listings_answers" in access exclusive mode nowait;
  end if;
end $fdb$;

do $fdb$
begin
  if pg_catalog.to_regclass('"public"."listings_with_answers"') is not null and not coalesce(pg_catalog.obj_description(pg_catalog.to_regclass('"public"."listings_with_answers"'), 'pg_class') = 'facetdb'
          and (select c.reloptions from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass('"public"."listings_with_answers"')) @> array['security_invoker=true']::text[]
          and array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings_with_answers"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
            = array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
              || array(select pg_catalog.format('%I %s %s', c.name, a.atttypid, a.atttypmod) from pg_catalog.unnest(array['is_scam', 'is_scam_probability', 'facetdb_status', 'facetdb_updated_at', 'facetdb_reviewed']::text[]) with ordinality as c(name, n)
                         left join pg_catalog.pg_attribute a on a.attrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and a.attnum > 0 and not a.attisdropped and a.attname = c.name
                        order by c.n), false) then
    lock table "public"."listings_with_answers" in access exclusive mode nowait;
  end if;
end $fdb$;

create schema if not exists "facetdb";

create table if not exists facetdb.store_migrations (
  version integer primary key,
  applied_at timestamptz not null default now()
);

create table if not exists facetdb.install (
  key text primary key,
  value text not null
);

create table if not exists facetdb.projects (
  id text primary key,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists facetdb.sources (
  id text primary key,
  project_id text not null references facetdb.projects (id),
  name text not null,
  kind text not null check (kind in ('plugin', 'api')),
  created_at timestamptz not null default now(),
  unique (project_id, name)
);

create table if not exists facetdb.question_set_versions (
  source_id text not null,
  version integer not null,
  content_hash text not null,
  question_set jsonb not null,
  created_at timestamptz not null default now(),
  primary key (source_id, version)
);

create table if not exists facetdb.decisions (
  id bigserial primary key,
  source_id text not null,
  record_key text not null,
  kind text not null check (kind in ('answer', 'human')),
  version integer not null,
  state_hash text not null,
  model text,
  answers jsonb,
  usage jsonb,
  question text,
  value jsonb,
  reviewer text,
  note text,
  at timestamptz not null,
  check ((kind = 'answer' and model is not null and answers is not null and usage is not null)
      or (kind = 'human' and question is not null and value is not null and reviewer is not null))
);

do $$
begin
  if to_regclass('facetdb.decisions_by_record') is null then
    create index decisions_by_record on facetdb.decisions (source_id, record_key, id);
  end if;
end $$;

create schema if not exists "facetdb";

create table if not exists "facetdb"."jobs" (
  record_key text primary key,
  enqueued_at timestamptz not null default now(),
  claimed_at timestamptz,
  claimed_by text
);

do $$
begin
  if to_regclass('"facetdb"."jobs_queue"') is null then
    create index "jobs_queue" on "facetdb"."jobs" (enqueued_at, record_key);
  end if;
end $$;

create table if not exists facetdb.records (
  source_id text not null,
  record_key text not null,
  state jsonb not null,
  hash text not null,
  status text not null,
  decision jsonb,
  reviewed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (source_id, record_key)
);

create table if not exists facetdb.credentials (
  project_id text not null references facetdb.projects (id),
  name text not null,
  ciphertext text not null,
  updated_at timestamptz not null default now(),
  primary key (project_id, name)
);

create table if not exists facetdb.api_keys (
  id text primary key,
  project_id text not null references facetdb.projects (id),
  name text not null,
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists facetdb.usage (
  project_id text not null,
  month text not null,
  input_tokens bigint not null default 0,
  primary key (project_id, month)
);

create table if not exists facetdb.usage_reservations (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  month text not null,
  tokens bigint not null,
  expires_at bigint not null
);

do $$
begin
  if to_regclass('facetdb.usage_reservations_by_month') is null then
    create index usage_reservations_by_month on facetdb.usage_reservations (project_id, month);
  end if;
end $$;

create table if not exists facetdb.usage_alerts (
  project_id text not null,
  month text not null,
  kind text not null,
  primary key (project_id, month, kind)
);

create table if not exists facetdb.alerts (
  key text primary key,
  state jsonb not null
);

create table if not exists facetdb.alert_history (
  id bigserial primary key,
  record jsonb not null
);

create table if not exists facetdb.heartbeats (
  project text primary key,
  at bigint not null
);

create table if not exists facetdb.cursors (
  run text primary key,
  cursor text,
  done boolean not null
);

insert into facetdb.store_migrations (version) values (1) on conflict (version) do nothing;

create table if not exists facetdb.webhook_outbox (
  id bigserial primary key,
  project_id text not null,
  endpoint text not null,
  payload text not null,
  attempts integer not null default 0,
  created_at bigint not null,
  next_attempt_at bigint not null,
  delivered_at bigint,
  gave_up_at bigint,
  last_error text,
  claimed_by text
);

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'claimed_by'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column claimed_by text;
  end if;
end $$;

do $$
begin
  if to_regclass('facetdb.webhook_outbox_due') is null then
    create index webhook_outbox_due on facetdb.webhook_outbox (next_attempt_at)
  where delivered_at is null and gave_up_at is null;
  end if;
end $$;

insert into facetdb.store_migrations (version) values (2) on conflict (version) do nothing;

create or replace function facetdb.reserve_usage(
  for_project text, for_month text, request_tokens bigint, token_limit bigint, at_ms bigint,
  lease_ends bigint, out reservation_id text, out month_total bigint)
language plpgsql
set search_path = ''
as $$
begin
  -- The month's usage row is the lock: a second reserve of the project waits here for the first
  -- to commit, and a finish takes the same row before the reservation, so neither order deadlocks.
  -- A project with no limit keeps answering whatever the count, so it needs no lock.
  if token_limit is not null then
    insert into facetdb.usage (project_id, month, input_tokens) values (for_project, for_month, 0)
    on conflict (project_id, month) do update set input_tokens = facetdb.usage.input_tokens;
  end if;
  -- Reservations whose lease ended give their headroom back; clearing them keeps the table small.
  delete from facetdb.usage_reservations r where r.project_id = for_project and r.expires_at <= at_ms;
  month_total := coalesce((select u.input_tokens from facetdb.usage u
                            where u.project_id = for_project and u.month = for_month), 0);
  insert into facetdb.usage_reservations (project_id, month, tokens, expires_at)
  select for_project, for_month, request_tokens, lease_ends
   where token_limit is null
      or month_total + coalesce((select sum(r.tokens) from facetdb.usage_reservations r
                                  where r.project_id = for_project and r.month = for_month
                                    and r.expires_at > at_ms), 0) < token_limit
  returning id::text into reservation_id;
end
$$;

revoke all on function facetdb.reserve_usage(text, text, bigint, bigint, bigint, bigint) from public;

insert into facetdb.store_migrations (version) values (3) on conflict (version) do nothing;

do $$
declare
  v_source record;
  v_old_prefix text;
  v_new_prefix text;
begin
  for v_source in select id, project_id, name from facetdb.sources where id = name loop
    v_old_prefix := (char_length(v_source.id)
        + (select count(*) from unnest(string_to_array(v_source.id, null)) c where ascii(c) > 65535))::text
      || ':' || v_source.id || ':';
    v_new_prefix := (char_length(v_source.project_id || ':' || v_source.name)
        + (select count(*) from unnest(string_to_array(v_source.project_id || ':' || v_source.name, null)) c
            where ascii(c) > 65535))::text
      || ':' || v_source.project_id || ':' || v_source.name || ':';
    if exists (select 1 from facetdb.records r where r.source_id = v_source.id) then
      update facetdb.jobs set record_key = v_new_prefix || substr(record_key, char_length(v_old_prefix) + 1)
       where left(record_key, char_length(v_old_prefix)) = v_old_prefix;
    end if;
    update facetdb.records set source_id = v_source.project_id || ':' || v_source.name
     where source_id = v_source.id;
    update facetdb.decisions set source_id = v_source.project_id || ':' || v_source.name
     where source_id = v_source.id;
    update facetdb.question_set_versions set source_id = v_source.project_id || ':' || v_source.name
     where source_id = v_source.id;
    update facetdb.sources set id = v_source.project_id || ':' || v_source.name
     where id = v_source.id;
  end loop;
end
$$;

insert into facetdb.store_migrations (version) values (4) on conflict (version) do nothing;

do $$
begin
  if to_regclass('facetdb.decisions_by_source') is null then
    create index decisions_by_source on facetdb.decisions (source_id, id);
  end if;
end $$;

insert into facetdb.store_migrations (version) values (5) on conflict (version) do nothing;

create table if not exists facetdb.reviews (
  source_id text not null,
  record_key text not null,
  state_hash text not null,
  open_questions jsonb not null,
  numbers jsonb not null,
  since timestamptz not null,
  locked_by text,
  locked_until timestamptz,
  skipped_by jsonb not null default '[]'::jsonb,
  primary key (source_id, record_key),
  check ((locked_by is null) = (locked_until is null))
);

create table if not exists facetdb.users (
  name text primary key,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists facetdb.runs (
  id bigserial primary key,
  source_id text not null,
  started_at timestamptz not null,
  ended_at timestamptz not null,
  claimed integer not null,
  answered integer not null,
  to_review integer not null,
  errors integer not null,
  discarded integer not null,
  tokens bigint not null
);

do $$
begin
  if to_regclass('facetdb.decisions_by_time') is null then
    create index decisions_by_time on facetdb.decisions (source_id, at desc, id);
  end if;
end $$;

insert into facetdb.store_migrations (version) values (6) on conflict (version) do nothing;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.usage_alerts') and attname = 'cap'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.usage_alerts add column cap bigint not null default 0;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint
                  where conrelid = to_regclass('facetdb.usage_alerts') and conname = 'usage_alerts_by_cap') then
    alter table facetdb.usage_alerts drop constraint usage_alerts_pkey, add constraint usage_alerts_by_cap primary key (project_id, month, kind, cap);
  end if;
end $$;

insert into facetdb.store_migrations (version) values (7) on conflict (version) do nothing;

create table if not exists facetdb.question_sets_in_force (
  source_id text primary key,
  version integer not null,
  question_set jsonb not null,
  recorded_at timestamptz not null
);

insert into facetdb.store_migrations (version) values (8) on conflict (version) do nothing;

do $$
begin
  if exists (select 1 from pg_catalog.pg_attribute
              where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'endpoint'
                and attnum > 0 and not attisdropped and attnotnull) then
    alter table facetdb.webhook_outbox alter column endpoint drop not null;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'source_id'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column source_id text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'record_key'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column record_key text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'plugin'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column plugin text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'action'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column action text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'position'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column position integer;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'batch_key'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column batch_key text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'superseded_at'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.webhook_outbox add column superseded_at bigint;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint
                  where conrelid = to_regclass('facetdb.webhook_outbox') and conname = 'webhook_outbox_endpoint_or_plugin') then
    alter table facetdb.webhook_outbox add constraint webhook_outbox_endpoint_or_plugin check (endpoint is not null or plugin is not null);
  end if;
end $$;

do $$
begin
  if to_regclass('facetdb.webhook_outbox_action') is null then
    create index webhook_outbox_action on facetdb.webhook_outbox (project_id, source_id, record_key, plugin, action, position, id)
  where plugin is not null;
  end if;
end $$;

do $$
begin
  if to_regclass('facetdb.worker_heartbeats') is null then
    create table facetdb.worker_heartbeats (
  project text not null,
  worker text not null,
  at bigint not null,
  primary key (project, worker)
);
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint
                  where conrelid = to_regclass('facetdb.sources') and conname = 'sources_kind_allowed') then
    alter table facetdb.sources drop constraint sources_kind_check, add constraint sources_kind_allowed check (kind in ('plugin', 'plugin-source', 'api'));
  end if;
end $$;

insert into facetdb.store_migrations (version) values (9) on conflict (version) do nothing;

do $$
begin
  if to_regclass('facetdb.webhook_outbox_batch') is null then
    create index webhook_outbox_batch on facetdb.webhook_outbox (project_id, batch_key, created_at, id)
  where batch_key is not null;
  end if;
end $$;

insert into facetdb.store_migrations (version) values (10) on conflict (version) do nothing;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.question_set_versions') and attname = 'answered_by'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.question_set_versions add column answered_by text;
  end if;
end $$;

insert into facetdb.store_migrations (version) values (11) on conflict (version) do nothing;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.question_set_versions') and attname = 'held_by'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.question_set_versions add column held_by text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
                  where attrelid = to_regclass('facetdb.question_set_versions') and attname = 'probe_at'
                    and attnum > 0 and not attisdropped) then
    alter table facetdb.question_set_versions add column probe_at bigint;
  end if;
end $$;

insert into facetdb.store_migrations (version) values (12) on conflict (version) do nothing;

create table if not exists "facetdb"."table_owners" (
  table_schema text not null,
  table_name text not null,
  project_id text not null references "facetdb"."projects" (id),
  installed_at timestamptz not null default now(),
  primary key (table_schema, table_name)
);

insert into "facetdb"."projects" (id, name) values ('proj_listings', 'Listings') on conflict (id) do nothing;

insert into "facetdb"."table_owners" (table_schema, table_name, project_id) values ('public', 'listings', 'proj_listings') on conflict (table_schema, table_name) do nothing;

select set_config('facetdb.install_schema', 'public', true), set_config('facetdb.install_table', 'listings', true), set_config('facetdb.install_project', 'proj_listings', true);

do $$
declare
  owner text;
begin
  select o.project_id into owner from "facetdb"."table_owners" o
   where o.table_schema = current_setting('facetdb.install_schema')
     and o.table_name = current_setting('facetdb.install_table');
  if owner is distinct from current_setting('facetdb.install_project') then
    raise exception using message = format('FacetDB: %s.%s already carries FacetDB columns from another project (%s); one table belongs to one project. Uninstall there first, or point this project at another table.',
      current_setting('facetdb.install_schema'), current_setting('facetdb.install_table'), owner);
  end if;
end $$;

select set_config('facetdb.install_view_schema', 'public', true), set_config('facetdb.install_view', 'listings_with_answers', true), set_config('facetdb.install_side_table', 'listings_answers', true), set_config('facetdb.install_schema', 'public', true), set_config('facetdb.install_table', 'listings', true);

create table if not exists "facetdb"."listings_answers" (
  "id" integer primary key
);

do $fdb$
begin
  if exists (select 1 from pg_catalog.unnest(array['is_scam', 'is_scam_probability', 'facetdb_status', 'facetdb_updated_at', 'facetdb_reviewed']::text[]) as c(name)
                   where not exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and a.attnum > 0 and not a.attisdropped and a.attname = c.name)) then
    alter table "facetdb"."listings_answers"
      add column if not exists "is_scam" boolean,
      add column if not exists "is_scam_probability" double precision,
      add column if not exists "facetdb_status" text not null default 'pending',
      add column if not exists "facetdb_updated_at" timestamptz,
      add column if not exists "facetdb_reviewed" boolean not null default false;
  end if;
end $fdb$;

do $fdb$
begin
  if pg_catalog.obj_description(pg_catalog.to_regclass('"facetdb"."listings_answers"'), 'pg_class') is distinct from 'facetdb side table of "public"."listings"' then
    comment on table "facetdb"."listings_answers" is 'facetdb side table of "public"."listings"';
  end if;
end $fdb$;

do $$
begin
  create temp table if not exists facetdb_view_grants (grantee_sql text, privilege text, grantable boolean) on commit drop;
  delete from facetdb_view_grants;
  insert into facetdb_view_grants
    select case when a.grantee = 0 then 'public' else quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) end,
           a.privilege_type, a.is_grantable
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      cross join lateral pg_catalog.aclexplode(c.relacl) a
     where n.nspname = current_setting('facetdb.install_view_schema') and c.relname = current_setting('facetdb.install_view')
       and a.grantee <> c.relowner;
end $$;

do $fdb$
begin
  if pg_catalog.to_regclass('"public"."listings_with_answers"') is not null and not coalesce(pg_catalog.obj_description(pg_catalog.to_regclass('"public"."listings_with_answers"'), 'pg_class') = 'facetdb'
          and (select c.reloptions from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass('"public"."listings_with_answers"')) @> array['security_invoker=true']::text[]
          and array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings_with_answers"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
            = array(select pg_catalog.format('%I %s %s', a.attname, a.atttypid, a.atttypmod) from pg_catalog.pg_attribute a
                     where a.attrelid = pg_catalog.to_regclass('"public"."listings"') and a.attnum > 0 and not a.attisdropped order by a.attnum)
              || array(select pg_catalog.format('%I %s %s', c.name, a.atttypid, a.atttypmod) from pg_catalog.unnest(array['is_scam', 'is_scam_probability', 'facetdb_status', 'facetdb_updated_at', 'facetdb_reviewed']::text[]) with ordinality as c(name, n)
                         left join pg_catalog.pg_attribute a on a.attrelid = pg_catalog.to_regclass('"facetdb"."listings_answers"') and a.attnum > 0 and not a.attisdropped and a.attname = c.name
                        order by c.n), false) then
    drop view "public"."listings_with_answers";
  end if;
end $fdb$;

do $fdb$
declare
  g record;
begin
  if pg_catalog.to_regclass('"public"."listings_with_answers"') is null then
    create view "public"."listings_with_answers" with (security_invoker = true) as
    select t.*,
      a."is_scam",
      a."is_scam_probability",
      coalesce(a."facetdb_status", 'pending') as "facetdb_status",
      a."facetdb_updated_at",
      coalesce(a."facetdb_reviewed", false) as "facetdb_reviewed"
      from "public"."listings" t
      left join "facetdb"."listings_answers" a on a."id" = t."id";
    comment on view "public"."listings_with_answers" is 'facetdb';
    for g in select * from facetdb_view_grants loop
      execute format('grant %s on %I.%I to %s%s', g.privilege, current_setting('facetdb.install_view_schema'),
                     current_setting('facetdb.install_view'), g.grantee_sql,
                     case when g.grantable then ' with grant option' else '' end);
    end loop;
  end if;
end $fdb$;

do $$
declare
  r record;
begin
  for r in
    select case when a.grantee = 0 then 'public' else quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) end as grantee_sql
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      cross join lateral pg_catalog.aclexplode(c.relacl) a
     where n.nspname = current_setting('facetdb.install_schema') and c.relname = current_setting('facetdb.install_table')
       and a.privilege_type = 'SELECT' and a.grantee <> c.relowner
  loop
    execute format('grant usage on schema %I to %s', 'facetdb', r.grantee_sql);
    execute format('grant select on %I.%I to %s', 'facetdb', current_setting('facetdb.install_side_table'), r.grantee_sql);
    execute format('grant select on %I.%I to %s', current_setting('facetdb.install_view_schema'), current_setting('facetdb.install_view'), r.grantee_sql);
  end loop;
end $$;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'facetdb_enqueue') then
    execute format('create role %I nologin', 'facetdb_enqueue');
  end if;
end $$;

do $$
begin
  if pg_catalog.current_setting('server_version_num')::int >= 160000 then
    execute format('grant %I to current_user with inherit true, set true', 'facetdb_enqueue');
  else
    execute format('grant %I to current_user', 'facetdb_enqueue');
  end if;
end $$;

grant usage on schema "facetdb" to "facetdb_enqueue";

grant insert on "facetdb"."jobs" to "facetdb_enqueue";

grant select (record_key), update (claimed_at, claimed_by) on "facetdb"."jobs" to "facetdb_enqueue";

grant select ("id", "facetdb_status"), update ("facetdb_status") on "facetdb"."listings_answers" to "facetdb_enqueue";

grant delete, truncate on "facetdb"."listings_answers" to "facetdb_enqueue";

create or replace function "facetdb"."enqueue"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  key text;
begin
  execute format('select ($1).%I::text', tg_argv[0]) into key using new;
  new."facetdb_status" := 'pending';
  insert into "facetdb"."jobs" (record_key)
  values (tg_argv[1] || key)
  on conflict (record_key) do update set claimed_at = null, claimed_by = null;
  perform pg_notify('facetdb_jobs', '');
  return new;
end $$;

create or replace function "facetdb"."enqueue_keep"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  key text;
begin
  execute format('select ($1).%I::text', tg_argv[0]) into key using new;
  insert into "facetdb"."jobs" (record_key)
  values (tg_argv[1] || key)
  on conflict (record_key) do update set claimed_at = null, claimed_by = null;
  perform pg_notify('facetdb_jobs', '');
  return new;
end $$;

create or replace function "facetdb"."enqueue_side"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  key text;
  key_type oid;
  base_type oid;
  same boolean;
  equality oid;
  op text;
begin
  if tg_argv[2] is distinct from 'facetdb' then
    raise exception 'FacetDB: facetdb.enqueue_side runs only as the trigger FacetDB installs';
  end if;
  -- The key, its type, and, in the same statement, its base type: `coalesce` with a null resolves
  -- a domain to the type under it, whose equality a domain key's index uses.
  execute format('select ($1).%1$I::text, pg_catalog.pg_typeof(($1).%1$I)::oid, pg_catalog.pg_typeof(coalesce(($1).%1$I, null))::oid',
                 tg_argv[0])
    into key, key_type, base_type using new;
  -- Keys compare in their own type, by the side key's index and the key's own equality (confirmed
  -- by the catalog, never taken as text: keyEquality); as text only while the record's key is not
  -- of the side key's type (the customer changed the key's type and migrate has not aligned the
  -- side key yet). The fifth argument, the type's oid as migrate read it, spares a
  -- catalog read per row when it matches; when it does not (absent, or a dump and restore gave the
  -- type another oid) the catalog says. When nothing can tell, the keys compare in their own type.
  same := key_type = case when tg_argv[4] ~ '^[0-9]{1,10}$'
              then case when tg_argv[4]::bigint < 4294967296 then tg_argv[4]::bigint::oid end end;
  if same is not true then
    same := key_type = (select a.atttypid from pg_catalog.pg_attribute a
                         where a.attrelid = pg_catalog.to_regclass(format('%I.%I', tg_argv[2], tg_argv[3]))
                           and a.attname = tg_argv[0] and not a.attisdropped);
  end if;
  equality := case when tg_argv[5] ~ '^[0-9]{1,10}$'
              then case when tg_argv[5]::bigint < 4294967296 then tg_argv[5]::bigint::oid end end;
  if base_type >= 16384 then
    if exists (select from pg_catalog.pg_amop m
                where m.amopopr = equality and m.amopmethod = 403 and m.amopstrategy = 3
                  and m.amoplefttype = base_type and m.amoprighttype = base_type) then
      op := pg_catalog.format('operator(%s)', equality::pg_catalog.regoper);
    else
      select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into op
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = pg_catalog.to_regclass(format('%I.%I', tg_argv[2], tg_argv[3])) and i.indisprimary;
    end if;
  end if;
  op := coalesce(op, '=');
  execute format(case when same is not false
                      then 'update %1$I.%2$I set %3$I = ''pending'' where %4$I %5$s ($1).%4$I and %3$I is distinct from ''pending'''
                      else 'update %1$I.%2$I set %3$I = ''pending'' where %4$I::text = ($1).%4$I::text and %3$I is distinct from ''pending''' end,
                 tg_argv[2], tg_argv[3], 'facetdb_status', tg_argv[0], op) using new;
  insert into "facetdb"."jobs" (record_key)
  values (tg_argv[1] || key)
  on conflict (record_key) do update set claimed_at = null, claimed_by = null;
  perform pg_notify('facetdb_jobs', '');
  return new;
end $$;

create or replace function "facetdb"."side_insert"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_side regclass := pg_catalog.to_regclass(pg_catalog.format('%I.%I', tg_argv[2], tg_argv[3]));
  v_root regclass := coalesce(pg_catalog.pg_partition_root(tg_relid), tg_relid);
  v_schema name;
  v_table name;
  v_key text := tg_argv[0];
  v_type oid;
  v_same boolean;
  v_new text;
  v_op text;
begin
  if tg_when <> 'AFTER' or tg_op <> 'INSERT' or tg_argv[2] is distinct from 'facetdb' then
    raise exception 'FacetDB: facetdb.side_insert runs only as the after-insert trigger FacetDB installs';
  end if;
  select n.nspname, c.relname into v_schema, v_table
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.oid = v_root;
  v_type := (select a.atttypid from pg_catalog.pg_attribute a
              where a.attrelid = v_side and a.attname = v_key and not a.attisdropped);
  v_same := v_type = (select a.atttypid from pg_catalog.pg_attribute a
                       where a.attrelid = tg_relid and a.attname = v_key and not a.attisdropped);
  if v_side is null or v_same is null
     or not (exists (select d.refobjid from pg_catalog.pg_policy p
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
     and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
   where p.polrelid = v_side and p.polname = 'facetdb_side_reads' and d.refobjid = v_root)
             or (not exists (select 1 from pg_catalog.pg_policy p
                              where p.polrelid = v_side and p.polname = 'facetdb_side_reads')
                 and pg_catalog.obj_description(v_side, 'pg_class') = 'facetdb side table of "' || replace(v_schema, '"', '""') || '"."' || replace(v_table, '"', '""') || '"')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege(v_side, 'DELETE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege(v_side, v_key, 'SELECT')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if v_type >= 16384 then
    select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into v_op
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = v_side and i.indisprimary;
  end if;
  v_op := coalesce(v_op, '=');
  if tg_level = 'STATEMENT' then
    execute pg_catalog.format('delete from %1$s a using facetdb_inserted o where ' || case when v_same then 'a.%2$I %3$s o.%2$I' else 'a.%2$I::text = o.%2$I::text' end, v_side, v_key, v_op);
  else
    execute pg_catalog.format('delete from %1$s a where ' || case when v_same then 'a.%2$I %3$s ($1).%2$I' else 'a.%2$I::text = ($1).%2$I::text' end, v_side, v_key, v_op) using new;
  end if;
  return null;
end $$;

create or replace function "facetdb"."side_delete"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_side regclass := pg_catalog.to_regclass(pg_catalog.format('%I.%I', tg_argv[2], tg_argv[3]));
  v_root regclass := coalesce(pg_catalog.pg_partition_root(tg_relid), tg_relid);
  v_schema name;
  v_table name;
  v_key text := tg_argv[0];
  v_type oid;
  v_same boolean;
  v_new text;
  v_op text;
begin
  if tg_when <> 'AFTER' or tg_op <> 'DELETE' or tg_level <> 'STATEMENT' or tg_argv[2] is distinct from 'facetdb' then
    raise exception 'FacetDB: facetdb.side_delete runs only as the after-delete trigger FacetDB installs';
  end if;
  select n.nspname, c.relname into v_schema, v_table
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.oid = v_root;
  v_type := (select a.atttypid from pg_catalog.pg_attribute a
              where a.attrelid = v_side and a.attname = v_key and not a.attisdropped);
  v_same := v_type = (select a.atttypid from pg_catalog.pg_attribute a
                       where a.attrelid = tg_relid and a.attname = v_key and not a.attisdropped);
  if v_side is null or v_same is null
     or not (exists (select d.refobjid from pg_catalog.pg_policy p
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
     and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
   where p.polrelid = v_side and p.polname = 'facetdb_side_reads' and d.refobjid = v_root)
             or (not exists (select 1 from pg_catalog.pg_policy p
                              where p.polrelid = v_side and p.polname = 'facetdb_side_reads')
                 and pg_catalog.obj_description(v_side, 'pg_class') = 'facetdb side table of "' || replace(v_schema, '"', '""') || '"."' || replace(v_table, '"', '""') || '"')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege(v_side, 'DELETE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege(v_side, v_key, 'SELECT')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if v_type >= 16384 then
    select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into v_op
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = v_side and i.indisprimary;
  end if;
  v_op := coalesce(v_op, '=');
  execute pg_catalog.format('delete from %1$s a using facetdb_deleted o where ' || case when v_same then 'a.%2$I %3$s o.%2$I' else 'a.%2$I::text = o.%2$I::text' end, v_side, v_key, v_op);
  return null;
end $$;

create or replace function "facetdb"."side_truncate"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_side regclass := pg_catalog.to_regclass(pg_catalog.format('%I.%I', tg_argv[2], tg_argv[3]));
  v_root regclass := coalesce(pg_catalog.pg_partition_root(tg_relid), tg_relid);
  v_schema name;
  v_table name;
  v_key text := tg_argv[0];
  v_type oid;
  v_same boolean;
  v_new text;
  v_op text;
begin
  if tg_when <> 'AFTER' or tg_op <> 'TRUNCATE' or tg_argv[2] is distinct from 'facetdb' then
    raise exception 'FacetDB: facetdb.side_truncate runs only as the after-truncate trigger FacetDB installs';
  end if;
  select n.nspname, c.relname into v_schema, v_table
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.oid = v_root;
  v_type := (select a.atttypid from pg_catalog.pg_attribute a
              where a.attrelid = v_side and a.attname = v_key and not a.attisdropped);
  v_same := v_type = (select a.atttypid from pg_catalog.pg_attribute a
                       where a.attrelid = tg_relid and a.attname = v_key and not a.attisdropped);
  if v_side is null or v_same is null
     or not (exists (select d.refobjid from pg_catalog.pg_policy p
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
     and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
   where p.polrelid = v_side and p.polname = 'facetdb_side_reads' and d.refobjid = v_root)
             or (not exists (select 1 from pg_catalog.pg_policy p
                              where p.polrelid = v_side and p.polname = 'facetdb_side_reads')
                 and pg_catalog.obj_description(v_side, 'pg_class') = 'facetdb side table of "' || replace(v_schema, '"', '""') || '"."' || replace(v_table, '"', '""') || '"')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege(v_side, 'TRUNCATE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege(v_side, 'DELETE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if v_type >= 16384 then
    select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into v_op
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = v_side and i.indisprimary;
  end if;
  v_op := coalesce(v_op, '=');
  -- A table with inheritance children: a truncate of it alone (truncate only) keeps theirs, and
  -- nothing here can tell the two apart. A partitioned table is always truncated whole.
  if exists (select 1 from pg_catalog.pg_inherits i where i.inhparent = tg_relid)
     and (select c.relkind from pg_catalog.pg_class c where c.oid = tg_relid) <> 'p' then
    raise warning 'FacetDB: %.% has child tables, whose records a truncate may have kept, so %.% keeps its answers. Run facetdb migrate --prune to remove those of records that are gone.',
      v_schema, v_table, tg_argv[2], tg_argv[3];
    return null;
  end if;
  begin
    execute pg_catalog.format('lock table %s in access exclusive mode nowait', v_side);
    execute pg_catalog.format('truncate table %s', v_side);
  exception when lock_not_available or object_in_use then
    -- Another session holds the side table, or this one has it open (a cursor): a delete waits
    -- for no table lock and minds no open cursor.
    execute pg_catalog.format('delete from %s', v_side);
  end;
  return null;
end $$;

create or replace function "facetdb"."side_rekey"() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_side regclass := pg_catalog.to_regclass(pg_catalog.format('%I.%I', tg_argv[2], tg_argv[3]));
  v_root regclass := coalesce(pg_catalog.pg_partition_root(tg_relid), tg_relid);
  v_schema name;
  v_table name;
  v_key text := tg_argv[0];
  v_type oid;
  v_same boolean;
  v_new text;
  v_op text;
begin
  if tg_when <> 'AFTER' or tg_op <> 'UPDATE' or tg_level <> 'ROW' or tg_argv[2] is distinct from 'facetdb' then
    raise exception 'FacetDB: facetdb.side_rekey runs only as the after-update trigger FacetDB installs';
  end if;
  select n.nspname, c.relname into v_schema, v_table
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.oid = v_root;
  v_type := (select a.atttypid from pg_catalog.pg_attribute a
              where a.attrelid = v_side and a.attname = v_key and not a.attisdropped);
  v_same := v_type = (select a.atttypid from pg_catalog.pg_attribute a
                       where a.attrelid = tg_relid and a.attname = v_key and not a.attisdropped);
  if v_side is null or v_same is null
     or not (exists (select d.refobjid from pg_catalog.pg_policy p
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
     and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
   where p.polrelid = v_side and p.polname = 'facetdb_side_reads' and d.refobjid = v_root)
             or (not exists (select 1 from pg_catalog.pg_policy p
                              where p.polrelid = v_side and p.polname = 'facetdb_side_reads')
                 and pg_catalog.obj_description(v_side, 'pg_class') = 'facetdb side table of "' || replace(v_schema, '"', '""') || '"."' || replace(v_table, '"', '""') || '"')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege(v_side, 'DELETE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege(v_side, v_key, 'SELECT')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.to_regclass('"facetdb"."jobs"') is not null) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_table_privilege('"facetdb"."jobs"', 'INSERT')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege('"facetdb"."jobs"', 'record_key', 'SELECT')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege('"facetdb"."jobs"', 'claimed_at', 'UPDATE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if not (pg_catalog.has_column_privilege('"facetdb"."jobs"', 'claimed_by', 'UPDATE')) then
    raise warning 'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op);
    return null;
  end if;
  if v_type >= 16384 then
    select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into v_op
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = v_side and i.indisprimary;
  end if;
  v_op := coalesce(v_op, '=');
  -- The answers under the old key were the record's before; any under the new key were another's.
  execute pg_catalog.format(case when v_same then 'delete from %1$s a where a.%2$I %3$s ($1).%2$I or a.%2$I %3$s ($2).%2$I'
                                 else 'delete from %1$s a where a.%2$I::text in (($1).%2$I::text, ($2).%2$I::text)' end,
                            v_side, v_key, v_op) using old, new;
  execute pg_catalog.format('select ($1).%I::text', v_key) into v_new using new;
  insert into "facetdb"."jobs" (record_key)
  values (tg_argv[1] || v_new)
  on conflict (record_key) do update set claimed_at = null, claimed_by = null;
  perform pg_catalog.pg_notify('facetdb_jobs', '');
  return null;
end $$;

grant create on schema "facetdb" to "facetdb_enqueue";

alter function "facetdb"."enqueue"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."enqueue"() from public;

alter function "facetdb"."enqueue_keep"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."enqueue_keep"() from public;

alter function "facetdb"."enqueue_side"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."enqueue_side"() from public;

alter function "facetdb"."side_insert"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."side_insert"() from public;

alter function "facetdb"."side_delete"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."side_delete"() from public;

alter function "facetdb"."side_truncate"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."side_truncate"() from public;

alter function "facetdb"."side_rekey"() owner to "facetdb_enqueue";

revoke execute on function "facetdb"."side_rekey"() from public;

revoke create on schema "facetdb" from "facetdb_enqueue";

drop trigger if exists "facetdb_listings" on "public"."listings";

create trigger "facetdb_listings" before insert or update of "title", "description"
  on "public"."listings" for each row execute function "facetdb"."enqueue_side"('id', 't:15:public.listings:', 'facetdb', 'listings_answers', '23', '96');

drop trigger if exists "facetdb_listings_ins" on "public"."listings";

create trigger "facetdb_listings_ins" after insert on "public"."listings"
  referencing new table as facetdb_inserted for each statement
  execute function "facetdb"."side_insert"('id', 't:15:public.listings:', 'facetdb', 'listings_answers', '23', '96');

drop trigger if exists "facetdb_listings_del" on "public"."listings";

create trigger "facetdb_listings_del" after delete on "public"."listings"
  referencing old table as facetdb_deleted for each statement
  execute function "facetdb"."side_delete"('id', 't:15:public.listings:', 'facetdb', 'listings_answers', '23', '96');

drop trigger if exists "facetdb_listings_trn" on "public"."listings";

create trigger "facetdb_listings_trn" after truncate on "public"."listings"
  for each statement execute function "facetdb"."side_truncate"('id', 't:15:public.listings:', 'facetdb', 'listings_answers', '23', '96');

drop trigger if exists "facetdb_listings_key" on "public"."listings";

create trigger "facetdb_listings_key" after update on "public"."listings"
  for each row when (old."id" is distinct from new."id")
  execute function "facetdb"."side_rekey"('id', 't:15:public.listings:', 'facetdb', 'listings_answers', '23', '96');

-- the worker password: set by `facetdb migrate` for the transaction, never printed;
-- run by hand, this script stops at the role below with a FacetDB message and changes nothing;

do $$
declare
  password text := nullif(current_setting('facetdb.worker_password', true), '');
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'facetdb_worker') then
    if password is null then
      raise exception 'FacetDB: the worker login facetdb_worker does not exist and no password was given for it';
    end if;
    execute format('create role %I login password %L', 'facetdb_worker', password);
  elsif password is not null then
    execute format('alter role %I with login password %L', 'facetdb_worker', password);
  end if;
end $$;

grant usage on schema "public" to "facetdb_worker";

grant select ("id", "title", "description")
  on "public"."listings" to "facetdb_worker";

grant select ("id", "is_scam", "is_scam_probability", "facetdb_status", "facetdb_updated_at", "facetdb_reviewed") on "facetdb"."listings_answers" to "facetdb_worker";

grant insert ("id", "is_scam", "is_scam_probability", "facetdb_status", "facetdb_updated_at", "facetdb_reviewed") on "facetdb"."listings_answers" to "facetdb_worker";

grant update ("is_scam", "is_scam_probability", "facetdb_status", "facetdb_updated_at", "facetdb_reviewed") on "facetdb"."listings_answers" to "facetdb_worker";

select set_config('facetdb.install_schema', 'public', true), set_config('facetdb.install_table', 'listings', true);

do $$
begin
  if not exists (select 1 from pg_catalog.pg_policies
                 where schemaname = current_setting('facetdb.install_schema')
                   and tablename = current_setting('facetdb.install_table')
                   and policyname = 'facetdb_reads') then
    execute format('create policy %I on %I.%I for select to %I using (true)',
                   'facetdb_reads', current_setting('facetdb.install_schema'), current_setting('facetdb.install_table'), 'facetdb_worker');
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_catalog.pg_attribute a
              where a.attrelid = format('%I.%I', current_setting('facetdb.install_schema'), current_setting('facetdb.install_table'))::regclass
                and a.attname = 'created_at' and not a.attisdropped) then
    execute format('grant select (%I) on %I.%I to %I', 'created_at', current_setting('facetdb.install_schema'), current_setting('facetdb.install_table'), 'facetdb_worker');
  end if;
end $$;

do $fdb$
begin
  if not coalesce((select c.relrowsecurity from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass('"facetdb"."listings_answers"')), false) then
    alter table "facetdb"."listings_answers" enable row level security;
  end if;
end $fdb$;

do $fdb$
begin
  if not exists (select 1 from pg_catalog.pg_policies where schemaname = 'facetdb'
                  and tablename = current_setting('facetdb.install_side_table') and policyname = 'facetdb_side_reads') then
    execute format('create policy %I on %I.%I for select using (exists (select 1 from %I.%I s where s.%I = %I.%I.%I))',
                   'facetdb_side_reads', 'facetdb', current_setting('facetdb.install_side_table'),
                   current_setting('facetdb.install_schema'), current_setting('facetdb.install_table'), 'id',
                   'facetdb', current_setting('facetdb.install_side_table'), 'id');
  end if;
  if not exists (select 1 from pg_catalog.pg_policies where schemaname = 'facetdb'
                  and tablename = current_setting('facetdb.install_side_table') and policyname = 'facetdb_side_workers') then
    execute format('create policy %I on %I.%I to %I, %I using (true) with check (true)',
                   'facetdb_side_workers', 'facetdb', current_setting('facetdb.install_side_table'), 'facetdb_worker', 'facetdb_enqueue');
  end if;
end $fdb$;

grant usage on schema "facetdb" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."api_keys" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."credentials" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."sources" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."projects" to "facetdb_worker";

grant select, insert on "facetdb"."question_set_versions" to "facetdb_worker";

grant select, insert, update on "facetdb"."question_sets_in_force" to "facetdb_worker";

grant select, insert on "facetdb"."decisions" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."jobs" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."records" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."usage" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."usage_reservations" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."usage_alerts" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."alerts" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."alert_history" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."heartbeats" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."worker_heartbeats" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."cursors" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."install" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."webhook_outbox" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."reviews" to "facetdb_worker";

grant select on "facetdb"."users" to "facetdb_worker";

grant select, insert, update, delete on "facetdb"."runs" to "facetdb_worker";

revoke update, delete on "facetdb"."question_set_versions" from "facetdb_worker";

revoke update, delete on "facetdb"."decisions" from "facetdb_worker";

revoke delete on "facetdb"."question_sets_in_force" from "facetdb_worker";

do $$
declare
  held text;
  owner text;
begin
  select string_agg(format('%s on %s granted by %s', x.privilege_type, c.relname, pg_catalog.pg_get_userbyid(x.grantor)), '; '
                    order by c.relname, x.privilege_type),
         min(pg_catalog.pg_get_userbyid(c.relowner))
    into held, owner
    from pg_catalog.pg_class c
    cross join lateral pg_catalog.aclexplode(c.relacl) x
   where c.oid in ('"facetdb"."question_set_versions"'::regclass, '"facetdb"."decisions"'::regclass)
     and x.grantee = (select oid from pg_catalog.pg_roles where rolname = 'facetdb_worker')
     and x.privilege_type in ('UPDATE', 'DELETE');
  if held is not null then
    raise exception using errcode = 'FD052', message = format('FacetDB: the worker login still holds %s on the append-only logs after the revoke; Postgres takes back only grants made by the role that runs it. Run facetdb migrate as the owner of the store''s tables (%s) or a member of its role, or have the role that granted it revoke it; nothing was changed.', held, owner);
  end if;
end $$;

do $$
declare
  held text;
  revokes text;
  through text;
  fix text;
  still text;
begin
  select string_agg(format('%s on %s, granted by %s', x.privilege_type, c.relname, pg_catalog.pg_get_userbyid(x.grantor)), '; '
                    order by c.relname, x.grantor) filter (where x.grantee = w.oid),
         string_agg(format('as %s: revoke %s on %I.%I from %s', pg_catalog.pg_get_userbyid(x.grantor), pg_catalog.lower(x.privilege_type), 'facetdb', c.relname, pg_catalog.quote_ident(w.rolname::text)), '; '
                    order by c.relname, x.grantor) filter (where x.grantee = w.oid),
         string_agg(format('%s on %s through %s, granted by %s', x.privilege_type, c.relname, coalesce(pg_catalog.pg_get_userbyid(nullif(x.grantee, 0::oid))::text, 'PUBLIC'), pg_catalog.pg_get_userbyid(x.grantor)), '; '
                    order by c.relname, x.grantee, x.grantor) filter (where x.grantee <> w.oid),
         string_agg(format('as %s: revoke %s on %I.%I from %s', pg_catalog.pg_get_userbyid(x.grantor), pg_catalog.lower(x.privilege_type), 'facetdb', c.relname, coalesce(pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(nullif(x.grantee, 0::oid))::text), 'public')), '; '
                    order by c.relname, x.grantee, x.grantor) filter (where x.grantee <> w.oid)
    into held, revokes, through, fix
    from pg_catalog.pg_class c
    cross join lateral pg_catalog.aclexplode(c.relacl) x
    cross join (select oid, rolname from pg_catalog.pg_roles where rolname = 'facetdb_worker') w
   where c.oid in ('"facetdb"."question_sets_in_force"'::regclass)
     and x.privilege_type = 'DELETE'
     and x.grantee <> c.relowner
     and (x.grantee = 0::oid
          or x.grantee in (select b.oid from pg_catalog.pg_roles b where pg_catalog.pg_has_role(w.oid, b.oid, 'MEMBER')));
  if held is not null then
    raise exception using errcode = 'FD052', message = format('FacetDB: the worker login still holds %s, after the revoke; Postgres takes back only grants made by the role that runs it. Run %s; then run facetdb migrate again; nothing was changed.', held, revokes);
  end if;
  if through is not null then
    raise exception using errcode = 'FD052', message = format('FacetDB: the worker login holds %s, which no revoke from the worker takes back. Run %s; then run facetdb migrate again; nothing was changed.', through, fix);
  end if;
  select string_agg(c.relname, ', ' order by c.relname)
    into still
    from pg_catalog.pg_class c
   where c.oid in ('"facetdb"."question_sets_in_force"'::regclass)
     and pg_catalog.has_table_privilege((select oid from pg_catalog.pg_roles where rolname = 'facetdb_worker'), c.oid, 'DELETE');
  if still is not null then
    raise exception using errcode = 'FD052', message = format('FacetDB: the worker login can still delete from %s (it owns the table, is a superuser, or holds the right through a role it is a member of); give the table back to the store''s owner, or take the superuser or that membership from the worker, then run facetdb migrate again; nothing was changed.', still);
  end if;
end $$;

grant update ("answered_by") on "facetdb"."question_set_versions" to "facetdb_worker";

grant update ("held_by", "probe_at") on "facetdb"."question_set_versions" to "facetdb_worker";

grant select on "facetdb"."store_migrations" to "facetdb_worker";

grant usage, select on sequence "facetdb"."decisions_id_seq" to "facetdb_worker";

grant usage, select on sequence "facetdb"."alert_history_id_seq" to "facetdb_worker";

grant usage, select on sequence "facetdb"."webhook_outbox_id_seq" to "facetdb_worker";

grant usage, select on sequence "facetdb"."runs_id_seq" to "facetdb_worker";

grant execute on function facetdb.reserve_usage(text, text, bigint, bigint, bigint, bigint) to "facetdb_worker";

commit;
