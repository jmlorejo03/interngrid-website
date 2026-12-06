create extension if not exists pgcrypto with schema extensions;

create table if not exists public.intern_local_accounts (
  id uuid primary key default gen_random_uuid(),
  username text not null,
  username_key text not null unique,
  password_hash text not null,
  failed_login_count integer not null default 0,
  locked_until timestamptz,
  linked_google_user_id uuid unique references auth.users (id) on delete set null,
  linked_google_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint intern_local_accounts_username_format
    check (username ~ '^[A-Za-z0-9._-]{3,24}$')
);

create table if not exists public.intern_local_account_sessions (
  token_hash text primary key,
  account_id uuid not null references public.intern_local_accounts (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists intern_local_account_sessions_account_id_idx
  on public.intern_local_account_sessions (account_id);

alter table public.intern_workspaces
  add column if not exists workspace_id uuid,
  add column if not exists local_account_id uuid;

update public.intern_workspaces
set workspace_id = gen_random_uuid()
where workspace_id is null;

alter table public.intern_workspaces
  alter column workspace_id set default gen_random_uuid(),
  alter column workspace_id set not null,
  drop constraint if exists intern_workspaces_pkey,
  alter column user_id drop not null,
  add constraint intern_workspaces_pkey primary key (workspace_id);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.intern_workspaces'::regclass
      and conname = 'intern_workspaces_user_id_key'
  ) then
    alter table public.intern_workspaces
      add constraint intern_workspaces_user_id_key unique (user_id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.intern_workspaces'::regclass
      and conname = 'intern_workspaces_local_account_id_key'
  ) then
    alter table public.intern_workspaces
      add constraint intern_workspaces_local_account_id_key unique (local_account_id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.intern_workspaces'::regclass
      and conname = 'intern_workspaces_local_account_id_fkey'
  ) then
    alter table public.intern_workspaces
      add constraint intern_workspaces_local_account_id_fkey
      foreign key (local_account_id)
      references public.intern_local_accounts (id)
      on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.intern_workspaces'::regclass
      and conname = 'intern_workspaces_exactly_one_owner'
  ) then
    alter table public.intern_workspaces
      add constraint intern_workspaces_exactly_one_owner
      check ((user_id is not null) <> (local_account_id is not null));
  end if;
end;
$$;

do $$
begin
  if to_regclass('public.intern_local_workspaces') is not null then
    execute $migration$
      insert into public.intern_workspaces (local_account_id, payload, updated_at)
      select account_id, payload, updated_at
      from public.intern_local_workspaces
      on conflict (local_account_id) do update
      set payload = excluded.payload,
          updated_at = excluded.updated_at
      where excluded.updated_at > intern_workspaces.updated_at
    $migration$;
  end if;
end;
$$;

alter table public.intern_local_accounts enable row level security;
alter table public.intern_local_account_sessions enable row level security;
alter table public.intern_workspaces enable row level security;

revoke all on public.intern_local_accounts from public, anon, authenticated;
revoke all on public.intern_local_account_sessions from public, anon, authenticated;

create or replace function public._issue_local_account_session(p_account_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_token text;
begin
  delete from public.intern_local_account_sessions
  where expires_at <= now();

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.intern_local_account_sessions (token_hash, account_id, expires_at)
  values (
    encode(extensions.digest(v_token, 'sha256'), 'hex'),
    p_account_id,
    now() + interval '30 days'
  );
  return v_token;
end;
$$;

create or replace function public._local_account_id_for_session(p_session_token text)
returns uuid
language sql
security definer
stable
set search_path = pg_catalog, public, extensions
as $$
  select account_id
  from public.intern_local_account_sessions
  where token_hash = encode(extensions.digest(coalesce(p_session_token, ''), 'sha256'), 'hex')
    and expires_at > now()
$$;

create or replace function public.register_local_account(p_username text, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_username text := btrim(coalesce(p_username, ''));
  v_account public.intern_local_accounts%rowtype;
  v_token text;
  v_password_digest text;
begin
  if v_username !~ '^[A-Za-z0-9._-]{3,24}$' then
    raise exception using errcode = '22023', message = 'invalid_username';
  end if;
  if p_password is null or char_length(p_password) < 8 or char_length(p_password) > 1024 then
    raise exception using errcode = '22023', message = 'invalid_password';
  end if;

  v_password_digest := encode(extensions.digest(convert_to(p_password, 'UTF8'), 'sha256'), 'hex');
  begin
    insert into public.intern_local_accounts (username, username_key, password_hash)
    values (v_username, lower(v_username), extensions.crypt(v_password_digest, extensions.gen_salt('bf', 12)))
    returning * into v_account;
  exception when unique_violation then
    raise exception using errcode = '23505', message = 'username_taken';
  end;

  insert into public.intern_workspaces (local_account_id, payload)
  values (v_account.id, '{}'::jsonb);

  v_token := public._issue_local_account_session(v_account.id);
  return jsonb_build_object(
    'account_id', v_account.id,
    'username', v_account.username,
    'linked_google_email', v_account.linked_google_email,
    'linked_google_user_id', v_account.linked_google_user_id,
    'session_token', v_token
  );
end;
$$;

create or replace function public.login_local_account(p_username text, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_account public.intern_local_accounts%rowtype;
  v_token text;
  v_password_digest text;
begin
  select *
  into v_account
  from public.intern_local_accounts
  where username_key = lower(btrim(coalesce(p_username, '')))
  for update;

  if not found then
    return jsonb_build_object('error', 'invalid_credentials');
  end if;
  if v_account.locked_until > now() then
    return jsonb_build_object('error', 'invalid_credentials');
  end if;

  v_password_digest := encode(extensions.digest(convert_to(coalesce(p_password, ''), 'UTF8'), 'sha256'), 'hex');
  if extensions.crypt(v_password_digest, v_account.password_hash) <> v_account.password_hash then
    update public.intern_local_accounts
    set failed_login_count = failed_login_count + 1,
        locked_until = case
          when failed_login_count + 1 >= 10 then now() + interval '15 minutes'
          else locked_until
        end
    where id = v_account.id;
    return jsonb_build_object('error', 'invalid_credentials');
  end if;

  update public.intern_local_accounts
  set failed_login_count = 0, locked_until = null, updated_at = now()
  where id = v_account.id
  returning * into v_account;

  v_token := public._issue_local_account_session(v_account.id);
  return jsonb_build_object(
    'account_id', v_account.id,
    'username', v_account.username,
    'linked_google_email', v_account.linked_google_email,
    'linked_google_user_id', v_account.linked_google_user_id,
    'session_token', v_token
  );
end;
$$;

create or replace function public.get_local_account_workspace(p_session_token text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_account_id uuid := public._local_account_id_for_session(p_session_token);
  v_payload jsonb;
begin
  if v_account_id is null then
    raise exception using errcode = '28000', message = 'local_session_expired';
  end if;

  select payload into v_payload
  from public.intern_workspaces
  where local_account_id = v_account_id;
  return coalesce(v_payload, '{}'::jsonb);
end;
$$;

create or replace function public.save_local_account_workspace(p_session_token text, p_payload jsonb)
returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_account_id uuid := public._local_account_id_for_session(p_session_token);
  v_updated_at timestamptz := now();
begin
  if v_account_id is null then
    raise exception using errcode = '28000', message = 'local_session_expired';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = '22023', message = 'workspace_payload_must_be_object';
  end if;

  insert into public.intern_workspaces (local_account_id, payload, updated_at)
  values (v_account_id, p_payload, v_updated_at)
  on conflict (local_account_id) do update
  set payload = excluded.payload, updated_at = excluded.updated_at;
  return v_updated_at;
end;
$$;

create or replace function public.logout_local_account(p_session_token text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
begin
  delete from public.intern_local_account_sessions
  where token_hash = encode(extensions.digest(coalesce(p_session_token, ''), 'sha256'), 'hex');
  return true;
end;
$$;

create or replace function public.link_local_account_google(p_session_token text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, auth
as $$
declare
  v_account_id uuid := public._local_account_id_for_session(p_session_token);
  v_account public.intern_local_accounts%rowtype;
  v_google_email text := auth.jwt() ->> 'email';
begin
  if v_account_id is null then
    raise exception using errcode = '28000', message = 'local_session_expired';
  end if;
  if auth.uid() is null or coalesce(auth.jwt() -> 'app_metadata' ->> 'provider', '') <> 'google' then
    raise exception using errcode = '42501', message = 'google_sign_in_required';
  end if;

  begin
    update public.intern_local_accounts
    set linked_google_user_id = auth.uid(),
        linked_google_email = v_google_email,
        updated_at = now()
    where id = v_account_id
      and (linked_google_user_id is null or linked_google_user_id = auth.uid())
    returning * into v_account;
  exception when unique_violation then
    raise exception using errcode = '23505', message = 'google_account_already_linked';
  end;

  if not found then
    raise exception using errcode = '23505', message = 'local_account_already_linked';
  end if;

  return jsonb_build_object(
    'account_id', v_account.id,
    'username', v_account.username,
    'linked_google_email', v_account.linked_google_email,
    'linked_google_user_id', v_account.linked_google_user_id
  );
end;
$$;

revoke all on function public._issue_local_account_session(uuid) from public, anon, authenticated;
revoke all on function public._local_account_id_for_session(text) from public, anon, authenticated;
revoke all on function public.register_local_account(text, text) from public;
revoke all on function public.login_local_account(text, text) from public;
revoke all on function public.get_local_account_workspace(text) from public;
revoke all on function public.save_local_account_workspace(text, jsonb) from public;
revoke all on function public.logout_local_account(text) from public;
revoke all on function public.link_local_account_google(text) from public;

grant execute on function public.register_local_account(text, text) to anon, authenticated;
grant execute on function public.login_local_account(text, text) to anon, authenticated;
grant execute on function public.get_local_account_workspace(text) to anon, authenticated;
grant execute on function public.save_local_account_workspace(text, jsonb) to anon, authenticated;
grant execute on function public.logout_local_account(text) to anon, authenticated;
grant execute on function public.link_local_account_google(text) to authenticated;
