begin;

alter table pili_admin.inquiry_replies
  add column transport text not null default 'resend' check (transport in ('resend', 'gmail')),
  add column gmail_attempt uuid,
  add column gmail_message_id text,
  drop constraint inquiry_replies_check,
  add constraint inquiry_replies_delivery_reference check (
    status not in ('sent', 'received') or provider_id is not null
      or (status = 'sent' and transport = 'gmail' and gmail_message_id is not null)
  );

create or replace function public.pili_inquiry_thread(p_inquiry_id uuid, p_before timestamptz, p_before_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  perform pili_admin.require_session();
  if not exists (select 1 from pili_admin.inquiries where id = p_inquiry_id) then
    raise sqlstate 'PT409' using message = 'changed';
  end if;

  with recent as (
    select r.id, r.created_at, r.subject, r.body, r.status, r.first_attempt_at, r.transport,
      r.gmail_attempt is not null as gmail_sending, u.email as author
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

create function pili_admin.prepare_reply(p_inquiry_id uuid, p_reply_id uuid, p_body text,
  p_transport text, p_attempt uuid)
returns jsonb language plpgsql set search_path = '' as $$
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
    insert into pili_admin.inquiry_replies (id, inquiry_id, staff_id, subject, body, status, transport)
    values (p_reply_id, p_inquiry_id, auth.uid(), 'Your inquiry to Pili Beach Resort', btrim(p_body), 'pending', p_transport)
    on conflict (id) do nothing;
  end if;

  select * into reply from pili_admin.inquiry_replies
  where id = p_reply_id and inquiry_id = p_inquiry_id and status <> 'received' for update;
  if not found or (p_body is not null and reply.body <> btrim(p_body)) then
    raise sqlstate 'PT409' using message = 'changed';
  end if;
  if reply.status = 'sent' then
    return jsonb_build_object('status', reply.status, 'transport', reply.transport);
  end if;
  if reply.transport <> p_transport then
    raise sqlstate 'PT409' using message = 'reply_transport_changed';
  end if;
  if p_transport = 'gmail' and (p_attempt is null or reply.gmail_attempt is not null) then
    raise sqlstate 'PT409' using message = 'gmail_reply_unconfirmed';
  end if;
  -- Resend keeps idempotency keys for 24 hours. Gmail instead claims each attempt once.
  if p_transport = 'resend' and reply.first_attempt_at <= clock_timestamp() - interval '23 hours' then
    raise sqlstate 'PT409' using message = 'reply_retry_expired';
  end if;

  insert into pili_admin.inquiry_reply_routes (inquiry_id) values (p_inquiry_id) on conflict do nothing;
  select token into route_token from pili_admin.inquiry_reply_routes where inquiry_id = p_inquiry_id;
  update pili_admin.inquiry_replies
  set first_attempt_at = coalesce(first_attempt_at, clock_timestamp()),
    gmail_attempt = p_attempt,
    status = case when p_transport = 'gmail' then 'pending' else status end
  where id = p_reply_id;

  return jsonb_build_object('id', reply.id, 'status', 'pending', 'to', guest_email,
    'subject', reply.subject, 'body', reply.body, 'route', route_token);
end;
$$;

create or replace function public.pili_prepare_inquiry_reply(p_inquiry_id uuid, p_reply_id uuid, p_body text)
returns jsonb language sql security definer set search_path = '' as $$
  select pili_admin.prepare_reply(p_inquiry_id, p_reply_id, p_body, 'resend', null);
$$;

create function public.pili_claim_gmail_reply(p_inquiry_id uuid, p_reply_id uuid, p_body text, p_attempt uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select pili_admin.prepare_reply(p_inquiry_id, p_reply_id, p_body, 'gmail', p_attempt);
$$;

create or replace function public.pili_finish_inquiry_reply(p_reply_id uuid, p_provider_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare reply pili_admin.inquiry_replies;
begin
  update pili_admin.inquiry_replies
  set status = case when p_provider_id is null then 'failed' else 'sent' end,
    provider_id = p_provider_id
  where id = p_reply_id and transport = 'resend' and status in ('pending', 'failed') and first_attempt_at is not null
  returning * into reply;

  if found and p_provider_id is not null then
    insert into pili_admin.activity (actor, event, subject_id)
    values (reply.staff_id, 'Sent an inquiry reply', reply.inquiry_id);
  end if;
end;
$$;

create function public.pili_finish_gmail_reply(p_reply_id uuid, p_attempt uuid, p_message_id text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare reply pili_admin.inquiry_replies;
begin
  update pili_admin.inquiry_replies
  set status = case when p_message_id is null then 'failed' else 'sent' end,
    gmail_message_id = p_message_id, gmail_attempt = null
  where id = p_reply_id and transport = 'gmail' and status = 'pending' and gmail_attempt = p_attempt
  returning * into reply;
  if not found then return false; end if;

  if p_message_id is not null then
    insert into pili_admin.activity (actor, event, subject_id)
    values (reply.staff_id, 'Sent an inquiry reply', reply.inquiry_id);
  end if;
  return true;
end;
$$;

revoke all on function pili_admin.prepare_reply(uuid, uuid, text, text, uuid),
  public.pili_claim_gmail_reply(uuid, uuid, text, uuid), public.pili_finish_gmail_reply(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.pili_claim_gmail_reply(uuid, uuid, text, uuid) to authenticated;
grant execute on function public.pili_finish_gmail_reply(uuid, uuid, text) to service_role;

commit;
