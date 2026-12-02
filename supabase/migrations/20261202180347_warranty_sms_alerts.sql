-- Only new warranty tickets are queued. Historical requests are not replayed.
create table public.warranty_sms_alerts (
  help_request_id uuid primary key references public.job_help_requests(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'queued', 'delivered', 'failed')),
  attempts integer not null default 0 check (attempts between 0 and 3),
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  lock_token uuid,
  twilio_sid text,
  provider_status text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz
);

create index warranty_sms_alerts_due_idx
  on public.warranty_sms_alerts (status, next_attempt_at);

alter table public.warranty_sms_alerts enable row level security;
revoke all on public.warranty_sms_alerts from public, anon, authenticated;
grant select, insert, update, delete on public.warranty_sms_alerts to service_role;

create function public.enqueue_warranty_sms_alert()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if lower(btrim(coalesce(new.predicted_answer_key, ''))) = 'warranty'
     or upper(ltrim(coalesce(new.question, ''))) like 'WARRANTY REVIEW REQUEST%' then
    insert into public.warranty_sms_alerts (help_request_id)
      values (new.id)
      on conflict (help_request_id) do nothing;
  end if;
  return new;
end;
$$;

revoke all on function public.enqueue_warranty_sms_alert() from public, anon, authenticated;
grant execute on function public.enqueue_warranty_sms_alert() to service_role;

create trigger queue_warranty_sms_after_insert
after insert on public.job_help_requests
for each row execute function public.enqueue_warranty_sms_alert();
