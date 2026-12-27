begin;

create table pili_admin.inquiry_reply_routes (
  inquiry_id uuid primary key references pili_admin.inquiries(id) on delete cascade,
  token uuid not null unique default gen_random_uuid()
);

create table pili_admin.inquiry_replies (
  id uuid primary key default gen_random_uuid(),
  inquiry_id uuid not null references pili_admin.inquiries(id) on delete cascade,
  created_at timestamptz not null default now(),
  staff_id uuid references auth.users(id) on delete set null,
  subject text not null check (char_length(subject) between 1 and 200),
  body text not null check (char_length(btrim(body)) between 1 and 20000),
  status text not null check (status in ('pending', 'failed', 'sent', 'received')),
  provider_id uuid unique,
  first_attempt_at timestamptz,
  check (status not in ('sent', 'received') or provider_id is not null)
);

create index pili_inquiry_replies_thread on pili_admin.inquiry_replies (inquiry_id, created_at desc, id desc);
alter table pili_admin.inquiry_reply_routes enable row level security;
alter table pili_admin.inquiry_replies enable row level security;

create function public.pili_inquiry_thread(p_inquiry_id uuid, p_before timestamptz, p_before_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  perform pili_admin.require_session();
  if not exists (select 1 from pili_admin.inquiries where id = p_inquiry_id) then
    raise sqlstate 'PT409' using message = 'changed';
  end if;

  with recent as (
    select r.id, r.created_at, r.subject, r.body, r.status, r.first_attempt_at, u.email as author
    from pili_admin.inquiry_replies r left join auth.users u on u.id = r.staff_id
    where r.inquiry_id = p_inquiry_id
      and (p_before is null or (r.created_at, r.id) < (p_before, p_before_id))
    order by r.created_at desc, r.id desc limit 31
  ), page as (
    select * from recent order by created_at desc, id desc limit 30
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(to_jsonb(page) order by created_at, id) from page), '[]'::jsonb),
    'has_earlier', (select count(*) > 30 from recent)
  ) into result;
  return result;
end;
$$;

create function public.pili_prepare_inquiry_reply(p_inquiry_id uuid, p_reply_id uuid, p_body text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  guest_email text;
  reply pili_admin.inquiry_replies;
  route_token uuid;
begin
  perform pili_admin.require_session();
  select email into guest_email from pili_admin.inquiries where id = p_inquiry_id;
  if not found then raise sqlstate 'PT409' using message = 'changed'; end if;

  if p_body is not null then
    if char_length(btrim(p_body)) not between 1 and 5000 then
      raise sqlstate 'PT400' using message = 'invalid_input';
    end if;
    insert into pili_admin.inquiry_replies (id, inquiry_id, staff_id, subject, body, status)
    values (p_reply_id, p_inquiry_id, auth.uid(), 'Your inquiry to Pili Beach Resort', btrim(p_body), 'pending')
    on conflict (id) do nothing;
  end if;

  select * into reply from pili_admin.inquiry_replies
  where id = p_reply_id and inquiry_id = p_inquiry_id and status <> 'received' for update;
  if not found or (p_body is not null and reply.body <> btrim(p_body)) then
    raise sqlstate 'PT409' using message = 'changed';
  end if;
  if reply.status = 'sent' then return jsonb_build_object('status', reply.status); end if;
  -- Keep all retries within Resend's 24-hour idempotency window.
  if reply.first_attempt_at <= clock_timestamp() - interval '23 hours' then
    raise sqlstate 'PT409' using message = 'reply_retry_expired';
  end if;

  insert into pili_admin.inquiry_reply_routes (inquiry_id) values (p_inquiry_id) on conflict do nothing;
  select token into route_token from pili_admin.inquiry_reply_routes where inquiry_id = p_inquiry_id;
  update pili_admin.inquiry_replies set first_attempt_at = coalesce(first_attempt_at, clock_timestamp())
  where id = p_reply_id;

  return jsonb_build_object('id', reply.id, 'status', reply.status, 'to', guest_email,
    'subject', reply.subject, 'body', reply.body, 'route', route_token);
end;
$$;

create function public.pili_finish_inquiry_reply(p_reply_id uuid, p_provider_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare reply pili_admin.inquiry_replies;
begin
  update pili_admin.inquiry_replies
  set status = case when p_provider_id is null then 'failed' else 'sent' end,
    provider_id = p_provider_id
  where id = p_reply_id and status in ('pending', 'failed') and first_attempt_at is not null
  returning * into reply;

  if found and p_provider_id is not null then
    insert into pili_admin.activity (actor, event, subject_id)
    values (reply.staff_id, 'Sent an inquiry reply', reply.inquiry_id);
  end if;
end;
$$;

create function public.pili_receive_inquiry_reply(p_route uuid, p_from text, p_subject text, p_body text,
  p_provider_id uuid, p_received_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare thread_id uuid;
begin
  select i.id into thread_id from pili_admin.inquiry_reply_routes r
  join pili_admin.inquiries i on i.id = r.inquiry_id
  where r.token = p_route and lower(i.email) = lower(p_from);

  if not found then return false; end if;
  insert into pili_admin.inquiry_replies (inquiry_id, created_at, subject, body, status, provider_id)
  values (thread_id, least(coalesce(p_received_at, now()), now()),
    coalesce(nullif(left(btrim(p_subject), 200), ''), 'Email follow-up'),
    coalesce(nullif(left(btrim(p_body), 20000), ''), 'This email had no message text.'), 'received', p_provider_id)
  on conflict (provider_id) do nothing;
  return found;
end;
$$;

revoke all on function public.pili_inquiry_thread(uuid, timestamptz, uuid),
  public.pili_prepare_inquiry_reply(uuid, uuid, text), public.pili_finish_inquiry_reply(uuid, uuid),
  public.pili_receive_inquiry_reply(uuid, text, text, text, uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.pili_inquiry_thread(uuid, timestamptz, uuid),
  public.pili_prepare_inquiry_reply(uuid, uuid, text) to authenticated;
grant execute on function public.pili_finish_inquiry_reply(uuid, uuid),
  public.pili_receive_inquiry_reply(uuid, text, text, text, uuid, timestamptz) to service_role;

commit;
