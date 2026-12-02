-- The initial snapshot covers the open Perth roster week. Later changes use the selected shift date.
alter table public.staff add column rate_effective_from date;
create table public.staff_rate_history (
  name_key text not null,
  effective_from date not null,
  cash_rate numeric,
  tax_rate numeric,
  gj_cash_rate numeric,
  gj_sunday_rate numeric,
  primary key (name_key, effective_from)
);
alter table public.staff_rate_history enable row level security;
revoke all on public.staff_rate_history from public, anon, authenticated;
grant select, insert, update on public.staff_rate_history to service_role;

create function public.record_staff_rate_history()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  change_date date := coalesce(new.rate_effective_from, (statement_timestamp() at time zone 'Australia/Perth')::date);
  previous public.staff_rate_history%rowtype;
begin
  select * into previous from public.staff_rate_history
    where name_key = lower(trim(new.name)) and effective_from <= change_date
    order by effective_from desc limit 1;
  if found and row(previous.cash_rate, previous.tax_rate, previous.gj_cash_rate, previous.gj_sunday_rate)
      is not distinct from row(new.cash_rate, new.tax_rate, new.gj_cash_rate, new.gj_sunday_rate) then
    return new;
  end if;

  insert into public.staff_rate_history
    (name_key, effective_from, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate)
  values
    (lower(trim(new.name)), change_date,
     new.cash_rate, new.tax_rate, new.gj_cash_rate, new.gj_sunday_rate)
  on conflict (name_key, effective_from) do update
    set cash_rate = excluded.cash_rate, tax_rate = excluded.tax_rate,
        gj_cash_rate = excluded.gj_cash_rate, gj_sunday_rate = excluded.gj_sunday_rate;
  return new;
end;
$$;
revoke all on function public.record_staff_rate_history() from public, anon, authenticated;

create trigger record_staff_rate_history
after insert or update of name, rate_effective_from, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate on public.staff
for each row execute function public.record_staff_rate_history();

insert into public.staff_rate_history
  (name_key, effective_from, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate)
select lower(trim(name)), date_trunc('week', statement_timestamp() at time zone 'Australia/Perth')::date,
       cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate
from public.staff;
