-- No client Storage policies are granted for this private worker bucket.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('epos-worker-sessions', 'epos-worker-sessions', false, 4194304, array['application/octet-stream'])
on conflict (id) do nothing;

do $$
begin
  if not exists (select 1 from storage.buckets where id = 'epos-worker-sessions' and public is false) then
    raise exception 'Epos session storage must be private';
  end if;
end $$;
