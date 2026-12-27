begin;

create schema pili_admin;
revoke all on schema pili_admin from public, anon, authenticated, service_role;

create table pili_admin.staff (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default true
);

create table pili_admin.sessions (
  id uuid primary key,
  user_id uuid not null references pili_admin.staff(user_id) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index pili_sessions_staff on pili_admin.sessions (user_id, expires_at) where revoked_at is null;

create table pili_admin.inquiries (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null check (char_length(btrim(name)) between 2 and 100),
  email text not null check (char_length(email) <= 254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  phone text not null default '' check (phone ~ '^[0-9+(). -]{0,32}$'),
  topic text not null check (topic in ('stay', 'event', 'general')),
  message text not null check (char_length(btrim(message)) between 10 and 3000),
  status text not null default 'new' check (status in ('new', 'in_progress', 'resolved')),
  staff_note text not null default '' check (char_length(staff_note) <= 3000),
  notification_sent_at timestamptz,
  version integer not null default 1
);
create index pili_inquiries_created on pili_admin.inquiries (created_at desc, id);

create function pili_admin.valid_room_rates(rates jsonb) returns boolean
language plpgsql immutable set search_path = '' as $$
declare item record;
begin
  if jsonb_typeof(rates) is distinct from 'object' then return false; end if;
  for item in select * from jsonb_each(rates) loop
    if item.key not in ('lion', 'lizard', 'turtle', 'gecko')
      or jsonb_typeof(item.value) is distinct from 'array' then return false; end if;
    if jsonb_array_length(item.value) <> 2
      or coalesce(item.value ->> 0, '') !~ '^[1-9][0-9]{0,5}$'
      or coalesce(item.value ->> 1, '') !~ '^[1-9][0-9]{0,5}$' then return false; end if;
    if (item.value ->> 0)::integer > (item.value ->> 1)::integer then return false; end if;
  end loop;
  return true;
end;
$$;

create table pili_admin.offers (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 3 and 100),
  description text not null check (char_length(btrim(description)) between 10 and 1800),
  details text not null default '' check (char_length(details) <= 2400),
  start_on date not null,
  end_on date not null check (end_on >= start_on and end_on <= date '2100-12-31'),
  image text not null check (image in ('beach', 'pool', 'sunset')),
  action text not null check (action in ('book', 'call', 'inquire')),
  status text not null check (status in ('draft', 'published', 'archived')),
  room_rates jsonb not null default '{}' check (pili_admin.valid_room_rates(room_rates)),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index pili_offers_live on pili_admin.offers (start_on, end_on) where status = 'published';

create table pili_admin.site_settings (
  singleton boolean primary key default true check (singleton),
  notice text not null default '' check (char_length(notice) <= 240),
  inquiries_enabled boolean not null default true,
  version integer not null default 1
);
insert into pili_admin.site_settings default values;

create table pili_admin.activity (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  actor uuid references auth.users(id) on delete set null,
  event text not null,
  subject_id uuid
);

create table pili_admin.rate_limits (
  bucket text not null,
  subject text not null,
  attempts integer not null,
  resets_at timestamptz not null,
  primary key (bucket, subject)
);
create index pili_rate_limits_reset on pili_admin.rate_limits (resets_at);

alter table pili_admin.staff enable row level security;
alter table pili_admin.sessions enable row level security;
alter table pili_admin.inquiries enable row level security;
alter table pili_admin.offers enable row level security;
alter table pili_admin.site_settings enable row level security;
alter table pili_admin.activity enable row level security;
alter table pili_admin.rate_limits enable row level security;

create function pili_admin.require_session() returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare deadline timestamptz;
begin
  if auth.jwt() ->> 'aal' = 'aal2' then
    select s.expires_at into deadline
    from pili_admin.sessions s
    join pili_admin.staff a on a.user_id = s.user_id and a.enabled
    join auth.sessions a_session on a_session.id = s.id and a_session.user_id = s.user_id
    where s.id = (auth.jwt() ->> 'session_id')::uuid and s.user_id = auth.uid()
      and s.revoked_at is null and s.expires_at > clock_timestamp()
      and (a_session.not_after is null or a_session.not_after > clock_timestamp());
  end if;
  if deadline is null then raise sqlstate 'PT401' using message = 'session_ended'; end if;
  return deadline;
end;
$$;

create function public.pili_is_staff() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from pili_admin.staff where user_id = auth.uid() and enabled);
$$;

create function public.pili_admit_session() returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  staff_id uuid := auth.uid();
  session_id uuid := (auth.jwt() ->> 'session_id')::uuid;
  deadline timestamptz;
  existing pili_admin.sessions;
begin
  if auth.jwt() ->> 'aal' is distinct from 'aal2' then
    raise sqlstate 'PT403' using message = 'mfa_required';
  end if;
  -- Serialize admissions for this account before checking the number of free slots.
  perform 1 from pili_admin.staff where user_id = staff_id and enabled for update;
  if not found then raise sqlstate 'PT403' using message = 'staff_only'; end if;

  select least(created_at + interval '15 minutes', not_after) into deadline
  from auth.sessions where id = session_id and user_id = staff_id;
  if deadline is null or deadline <= clock_timestamp() then
    raise sqlstate 'PT401' using message = 'session_ended';
  end if;
  select * into existing from pili_admin.sessions where id = session_id;
  if found then return pili_admin.require_session(); end if;

  if (select count(*) from pili_admin.sessions s join auth.sessions a on a.id = s.id and a.user_id = s.user_id
      where s.user_id = staff_id and s.revoked_at is null and s.expires_at > clock_timestamp()
        and (a.not_after is null or a.not_after > clock_timestamp())) >= 2 then
    raise sqlstate 'PT409' using message = 'session_limit';
  end if;
  delete from pili_admin.sessions where user_id = staff_id and expires_at <= clock_timestamp();
  insert into pili_admin.sessions (id, user_id, expires_at) values (session_id, staff_id, deadline);
  insert into pili_admin.activity (actor, event) values (staff_id, 'Signed in');
  return deadline;
end;
$$;

create function public.pili_session_deadline() returns timestamptz
language sql security definer set search_path = '' as $$ select pili_admin.require_session(); $$;

create function public.pili_end_session() returns void
language plpgsql security definer set search_path = '' as $$
begin
  update pili_admin.sessions set revoked_at = clock_timestamp()
  where id = (auth.jwt() ->> 'session_id')::uuid and user_id = auth.uid() and revoked_at is null;
  if found then insert into pili_admin.activity (actor, event) values (auth.uid(), 'Signed out'); end if;
end;
$$;

create function public.pili_take_rate_limit(p_bucket text, p_subject text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  limit_count integer := case p_bucket when 'login_ip' then 24 when 'login_account' then 8
    when 'mfa_ip' then 24 when 'inquiry_ip' then 6 end;
  attempt_count integer;
  request_time timestamptz := clock_timestamp();
begin
  if limit_count is null or p_subject is null or p_subject !~ '^[a-f0-9]{64}$' then return false; end if;
  delete from pili_admin.rate_limits where resets_at < request_time - interval '1 day';
  insert into pili_admin.rate_limits as r (bucket, subject, attempts, resets_at)
  values (p_bucket, p_subject, 1, request_time + interval '15 minutes')
  on conflict (bucket, subject) do update
    set attempts = case when r.resets_at <= request_time then 1 else least(r.attempts + 1, 25) end,
        resets_at = case when r.resets_at <= request_time then excluded.resets_at else r.resets_at end
  returning attempts into attempt_count;
  return attempt_count <= limit_count;
end;
$$;

create function public.pili_submit_inquiry(p_id uuid, p_name text, p_email text, p_phone text, p_topic text, p_message text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare inquiry pili_admin.inquiries;
begin
  perform 1 from pili_admin.site_settings where singleton and inquiries_enabled for share;
  if not found then raise sqlstate 'PT403' using message = 'inquiries_paused'; end if;
  insert into pili_admin.inquiries (id, name, email, phone, topic, message)
  values (p_id, btrim(p_name), lower(btrim(p_email)), btrim(p_phone), p_topic, btrim(p_message))
  on conflict (id) do nothing;
  select * into inquiry from pili_admin.inquiries where id = p_id
    and name = btrim(p_name) and email = lower(btrim(p_email)) and phone = btrim(p_phone)
    and topic = p_topic and message = btrim(p_message);
  if not found then raise sqlstate 'PT409' using message = 'changed'; end if;
  return to_jsonb(inquiry);
end;
$$;

create function public.pili_notification_inquiry(p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inquiry pili_admin.inquiries;
begin
  perform pili_admin.require_session();
  select * into inquiry from pili_admin.inquiries where id = p_id;
  if not found then raise sqlstate 'PT409' using message = 'changed'; end if;
  return to_jsonb(inquiry);
end;
$$;

create function public.pili_mark_notified(p_id uuid) returns void
language sql security definer set search_path = '' as $$
  update pili_admin.inquiries set notification_sent_at = clock_timestamp()
  where id = p_id and notification_sent_at is null;
$$;

create function public.pili_site() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('notice', s.notice, 'inquiries_enabled', s.inquiries_enabled, 'offers', coalesce((
    select jsonb_agg(to_jsonb(o) order by o.start_on desc, o.id) from (
      select id, title, description, details, start_on, end_on, image, action, room_rates
      from pili_admin.offers where status = 'published'
        and (now() at time zone 'Asia/Manila')::date between start_on and end_on
      order by start_on desc, id limit 50
    ) o
  ), '[]'::jsonb)) from pili_admin.site_settings s where s.singleton;
$$;

create function public.pili_workspace(p_search text, p_status text, p_offset integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  perform pili_admin.require_session();
  with filtered as (
    select i.* from pili_admin.inquiries i
    where (p_status = '' or i.status = p_status)
      and position(lower(left(coalesce(p_search, ''), 120)) in lower(i.name || ' ' || i.email || ' ' || i.phone || ' ' || i.message)) > 0
  ), page as (
    select * from filtered order by created_at desc, id limit 25 offset greatest(p_offset, 0)
  ), offers as (
    select * from pili_admin.offers order by updated_at desc, id
  ), activity as (
    select a.id, a.created_at, a.event, u.email as actor
    from pili_admin.activity a left join auth.users u on u.id = a.actor order by a.id desc limit 25
  )
  select jsonb_build_object(
    'inquiries', coalesce((select jsonb_agg(to_jsonb(page) order by created_at desc, id) from page), '[]'::jsonb),
    'inquiry_count', (select count(*) from filtered),
    'new_count', (select count(*) from pili_admin.inquiries where status = 'new'),
    'offers', coalesce((select jsonb_agg(to_jsonb(offers) order by updated_at desc, id) from offers), '[]'::jsonb),
    'settings', (select to_jsonb(s) - 'singleton' from pili_admin.site_settings s where singleton),
    'activity', coalesce((select jsonb_agg(to_jsonb(activity) order by id desc) from activity), '[]'::jsonb),
    'today', (now() at time zone 'Asia/Manila')::date
  ) into result;
  return result;
end;
$$;

create function public.pili_update_inquiry(p_id uuid, p_version integer, p_status text, p_note text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pili_admin.require_session();
  update pili_admin.inquiries set status = p_status, staff_note = p_note, version = version + 1
    where id = p_id and version = p_version;
  if not found then raise sqlstate 'PT409' using message = 'changed'; end if;
  insert into pili_admin.activity (actor, event, subject_id) values (auth.uid(), 'Updated an inquiry', p_id);
end;
$$;

create function public.pili_save_offer(p_id uuid, p_version integer, p_offer jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare offer_id uuid;
begin
  perform pili_admin.require_session();
  if p_id is null then
    insert into pili_admin.offers (title, description, details, start_on, end_on, image, action, status, room_rates)
    values (btrim(p_offer ->> 'title'), btrim(p_offer ->> 'description'), p_offer ->> 'details',
      (p_offer ->> 'start_on')::date, (p_offer ->> 'end_on')::date, p_offer ->> 'image', p_offer ->> 'action',
      p_offer ->> 'status', p_offer -> 'room_rates') returning id into offer_id;
  else
    update pili_admin.offers set title = btrim(p_offer ->> 'title'), description = btrim(p_offer ->> 'description'),
      details = p_offer ->> 'details', start_on = (p_offer ->> 'start_on')::date, end_on = (p_offer ->> 'end_on')::date,
      image = p_offer ->> 'image', action = p_offer ->> 'action', status = p_offer ->> 'status',
      room_rates = p_offer -> 'room_rates', version = version + 1, updated_at = clock_timestamp()
    where id = p_id and version = p_version returning id into offer_id;
    if not found then raise sqlstate 'PT409' using message = 'changed'; end if;
  end if;
  insert into pili_admin.activity (actor, event, subject_id)
  values (auth.uid(), case p_offer ->> 'status' when 'published' then 'Saved a published offer'
    when 'archived' then 'Archived an offer' else 'Saved an offer draft' end, offer_id);
  return offer_id;
end;
$$;

create function public.pili_save_settings(p_version integer, p_notice text, p_inquiries_enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pili_admin.require_session();
  update pili_admin.site_settings set notice = btrim(p_notice), inquiries_enabled = p_inquiries_enabled,
    version = version + 1 where singleton and version = p_version;
  if not found then raise sqlstate 'PT409' using message = 'changed'; end if;
  insert into pili_admin.activity (actor, event) values (auth.uid(), 'Updated website settings');
end;
$$;

revoke all on function public.pili_site(), public.pili_take_rate_limit(text, text),
  public.pili_submit_inquiry(uuid, text, text, text, text, text), public.pili_mark_notified(uuid),
  public.pili_notification_inquiry(uuid), public.pili_is_staff(), public.pili_admit_session(),
  public.pili_session_deadline(), public.pili_end_session(), public.pili_workspace(text, text, integer),
  public.pili_update_inquiry(uuid, integer, text, text), public.pili_save_offer(uuid, integer, jsonb),
  public.pili_save_settings(integer, text, boolean) from public, anon, authenticated, service_role;
grant execute on function public.pili_site() to anon;
grant execute on function public.pili_take_rate_limit(text, text),
  public.pili_submit_inquiry(uuid, text, text, text, text, text), public.pili_mark_notified(uuid) to service_role;
grant execute on function public.pili_is_staff(), public.pili_admit_session(), public.pili_session_deadline(),
  public.pili_end_session(), public.pili_workspace(text, text, integer), public.pili_notification_inquiry(uuid),
  public.pili_update_inquiry(uuid, integer, text, text),
  public.pili_save_offer(uuid, integer, jsonb), public.pili_save_settings(integer, text, boolean) to authenticated;

insert into pili_admin.offers (title, description, details, start_on, end_on, image, action, status, room_rates)
values (
  'Christmas Party & Team Celebration',
  'Host your Christmas party, family reunion, or team gathering by the beach or pool.',
  E'Cozy beachfront ambiance and a spacious poolside area\nBuffet setup for lunch or dinner\nLive music, acoustic entertainment, and an emcee\nTeam-building activities and seminar space\nChristmas decorations, lights, and sound\nBar and restaurant service\nCall to ask about available December dates.',
  '2026-11-01', '2026-12-31', 'pool', 'call', 'published', '{}'
), (
  'Habagat Promo', 'These rates apply to stays during the Habagat offer period.', '',
  '2026-07-01', '2026-11-30', 'beach', 'book', 'published',
  '{"lion":[5000,6000],"lizard":[3000,3500],"turtle":[2000,2500],"gecko":[2000,2500]}'
);

commit;
