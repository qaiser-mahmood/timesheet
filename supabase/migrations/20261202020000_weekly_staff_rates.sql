-- Rates take effect on the Monday of the Perth pay week in which they are set.
create table public.weekly_staff_rates (
  name_key text not null,
  effective_week date not null,
  cash_rate numeric,
  tax_rate numeric,
  gj_cash_rate numeric,
  gj_sunday_rate numeric,
  primary key (name_key, effective_week)
);
alter table public.weekly_staff_rates enable row level security;
revoke all on public.weekly_staff_rates from public, anon, authenticated;
grant select, insert, update on public.weekly_staff_rates to service_role;

create function public.record_weekly_staff_rates()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if row(old.name, old.cash_rate, old.tax_rate, old.gj_cash_rate, old.gj_sunday_rate)
        is not distinct from row(new.name, new.cash_rate, new.tax_rate, new.gj_cash_rate, new.gj_sunday_rate) then
      return new;
    end if;
  end if;

  insert into public.weekly_staff_rates
    (name_key, effective_week, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate)
  values
    (lower(trim(new.name)), date_trunc('week', statement_timestamp() at time zone 'Australia/Perth')::date,
     new.cash_rate, new.tax_rate, new.gj_cash_rate, new.gj_sunday_rate)
  on conflict (name_key, effective_week) do update
    set cash_rate = excluded.cash_rate, tax_rate = excluded.tax_rate,
        gj_cash_rate = excluded.gj_cash_rate, gj_sunday_rate = excluded.gj_sunday_rate;
  return new;
end;
$$;
revoke all on function public.record_weekly_staff_rates() from public, anon, authenticated;

create trigger record_weekly_staff_rates
after insert or update of name, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate on public.staff
for each row execute function public.record_weekly_staff_rates();

insert into public.weekly_staff_rates
  (name_key, effective_week, cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate)
select lower(trim(name)), date_trunc('week', statement_timestamp() at time zone 'Australia/Perth')::date,
       cash_rate, tax_rate, gj_cash_rate, gj_sunday_rate
from public.staff;
