begin;

alter table pili_admin.inquiries add column notification_gmail_attempt uuid;

create function public.pili_claim_gmail_notification(p_id uuid, p_attempt uuid)
returns text language plpgsql security definer set search_path = '' as $$
begin
  update pili_admin.inquiries
  set notification_gmail_attempt = p_attempt
  where id = p_id and notification_sent_at is null and notification_gmail_attempt is null
    and p_attempt is not null;
  if found then return 'claimed'; end if;

  if exists (select 1 from pili_admin.inquiries where id = p_id and notification_sent_at is not null) then
    return 'sent';
  end if;
  return 'unconfirmed';
end;
$$;

create function public.pili_finish_gmail_notification(p_id uuid, p_attempt uuid, p_sent boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update pili_admin.inquiries
  set notification_gmail_attempt = null,
      notification_sent_at = case when p_sent then clock_timestamp() else notification_sent_at end
  where id = p_id and notification_gmail_attempt = p_attempt
    and notification_sent_at is null and p_sent is not null;
  return found;
end;
$$;

revoke all on function public.pili_claim_gmail_notification(uuid, uuid),
  public.pili_finish_gmail_notification(uuid, uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.pili_claim_gmail_notification(uuid, uuid),
  public.pili_finish_gmail_notification(uuid, uuid, boolean) to service_role;

commit;
