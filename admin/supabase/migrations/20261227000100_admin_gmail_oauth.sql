begin;

create table pili_admin.gmail_oauth_connections (
  email text not null,
  client_id text not null,
  sealed_refresh_token text not null check (char_length(sealed_refresh_token) between 1 and 8192),
  connected_at timestamptz not null default now(),
  primary key (email, client_id)
);
alter table pili_admin.gmail_oauth_connections enable row level security;

create function public.pili_gmail_oauth_context(p_email text, p_client_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare staff_email text;
begin
  perform pili_admin.require_session();
  select lower(email) into staff_email from auth.users
  where id = auth.uid() and email_confirmed_at is not null;

  return jsonb_build_object(
    'user_id', auth.uid(), 'session_id', auth.jwt() ->> 'session_id',
    'can_connect', coalesce(staff_email = p_email, false),
    'connected', exists (
      select 1 from pili_admin.gmail_oauth_connections where email = p_email and client_id = p_client_id
    )
  );
end;
$$;

create function public.pili_gmail_oauth_save(p_user_id uuid, p_session_id uuid, p_email text,
  p_client_id text, p_sealed_refresh_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  -- The callback must still belong to the owner who started OAuth from an active admin session.
  perform 1 from pili_admin.sessions s
  join pili_admin.staff staff on staff.user_id = s.user_id and staff.enabled
  join auth.sessions a on a.id = s.id and a.user_id = s.user_id
  join auth.users u on u.id = s.user_id and u.email_confirmed_at is not null
  where s.id = p_session_id and s.user_id = p_user_id and lower(u.email) = p_email
    and s.revoked_at is null and s.expires_at > clock_timestamp()
    and (a.not_after is null or a.not_after > clock_timestamp())
  for update of s;
  if not found then return false; end if;

  insert into pili_admin.gmail_oauth_connections (email, client_id, sealed_refresh_token)
  values (p_email, p_client_id, p_sealed_refresh_token)
  on conflict (email, client_id) do update
    set sealed_refresh_token = excluded.sealed_refresh_token, connected_at = clock_timestamp();
  insert into pili_admin.activity (actor, event) values (p_user_id, 'Connected Gmail for inquiry replies');
  return true;
end;
$$;

create function public.pili_gmail_oauth_read(p_email text, p_client_id text)
returns text language sql stable security definer set search_path = '' as $$
  select sealed_refresh_token from pili_admin.gmail_oauth_connections
  where email = p_email and client_id = p_client_id;
$$;

revoke all on function public.pili_gmail_oauth_context(text, text),
  public.pili_gmail_oauth_save(uuid, uuid, text, text, text), public.pili_gmail_oauth_read(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.pili_gmail_oauth_context(text, text) to authenticated;
grant execute on function public.pili_gmail_oauth_save(uuid, uuid, text, text, text),
  public.pili_gmail_oauth_read(text, text) to service_role;

commit;
