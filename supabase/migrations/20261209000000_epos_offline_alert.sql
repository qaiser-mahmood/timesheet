create table public.epos_offline_alert (id integer primary key check (id = 1));
alter table public.epos_offline_alert enable row level security;
revoke all on public.epos_offline_alert from public, anon, authenticated;
grant select, insert, delete on public.epos_offline_alert to service_role;
