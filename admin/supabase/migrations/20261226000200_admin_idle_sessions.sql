begin;

create or replace function public.pili_admit_session() returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  staff_id uuid := auth.uid();
  session_id uuid := (auth.jwt() ->> 'session_id')::uuid;
  auth_started timestamptz;
  auth_deadline timestamptz;
  admitted_at timestamptz;
  deadline timestamptz;
begin
  if auth.jwt() ->> 'aal' is distinct from 'aal2' then
    raise sqlstate 'PT403' using message = 'mfa_required';
  end if;
  -- Serialize admissions for this account before checking the number of free slots.
  perform 1 from pili_admin.staff where user_id = staff_id and enabled for update;
  if not found then raise sqlstate 'PT403' using message = 'staff_only'; end if;

  if exists (select 1 from pili_admin.sessions where id = session_id) then
    return pili_admin.require_session();
  end if;

  admitted_at := clock_timestamp();
  select created_at, not_after into auth_started, auth_deadline
  from auth.sessions where id = session_id and user_id = staff_id;
  -- Limit first admission so an expired slot cannot be recreated with an old Auth session.
  if auth_started is null or least(auth_started + interval '15 minutes', auth_deadline) <= admitted_at then
    raise sqlstate 'PT401' using message = 'session_ended';
  end if;

  if (select count(*) from pili_admin.sessions s join auth.sessions a on a.id = s.id and a.user_id = s.user_id
      where s.user_id = staff_id and s.revoked_at is null and s.expires_at > admitted_at
        and (a.not_after is null or a.not_after > admitted_at)) >= 2 then
    raise sqlstate 'PT409' using message = 'session_limit';
  end if;

  deadline := least(admitted_at + interval '18 minutes', auth_deadline);
  delete from pili_admin.sessions s
  where s.user_id = staff_id and s.expires_at <= admitted_at and not exists (
    select 1 from auth.sessions a
    where a.id = s.id and a.user_id = staff_id and a.created_at + interval '15 minutes' > admitted_at
  );
  insert into pili_admin.sessions (id, user_id, expires_at) values (session_id, staff_id, deadline);
  insert into pili_admin.activity (actor, event) values (staff_id, 'Signed in');
  return deadline;
end;
$$;

create function public.pili_touch_session(p_idle_ms integer) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  checked_at timestamptz;
  deadline timestamptz;
begin
  if p_idle_ms is null or p_idle_ms < 0 or p_idle_ms > 60000 then
    raise sqlstate 'PT400' using message = 'invalid_input';
  end if;
  perform pili_admin.require_session();

  -- Keep the expiration based on the input event, even for a batched heartbeat.
  checked_at := clock_timestamp();
  update pili_admin.sessions s
  set expires_at = least(
    greatest(s.expires_at, checked_at + interval '18 minutes' - p_idle_ms * interval '1 millisecond'),
    a.not_after
  )
  from auth.sessions a
  where s.id = (auth.jwt() ->> 'session_id')::uuid and s.user_id = auth.uid()
    and a.id = s.id and a.user_id = s.user_id
    and s.revoked_at is null and s.expires_at > clock_timestamp()
    and (a.not_after is null or a.not_after > clock_timestamp())
  returning s.expires_at into deadline;

  if deadline is null then raise sqlstate 'PT401' using message = 'session_ended'; end if;
  return deadline;
end;
$$;

revoke all on function public.pili_touch_session(integer) from public, anon, authenticated, service_role;
grant execute on function public.pili_touch_session(integer) to authenticated;

commit;
