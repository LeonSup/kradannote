create extension if not exists "pgcrypto";

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique,
  display_name text,
  created_at timestamptz default now()
);

create table public.notebooks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  type text not null check (type in ('diary','album','book','other')),
  title text not null default '',
  cover_type text not null default 'color' check (cover_type in ('color','image')),
  cover_color text default '#6c8ebf',
  cover_image text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table public.pages (
  id uuid primary key default gen_random_uuid(),
  notebook_id uuid not null references public.notebooks(id) on delete cascade,
  position double precision not null default 0,
  title text default '',
  page_date date,
  chapter text default '',
  content text default '',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index on public.pages(notebook_id, position);

create table public.groups (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  created_at timestamptz default now()
);

create table public.group_members (
  group_id uuid references public.groups(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  primary key (group_id, user_id)
);

create table public.shares (
  id uuid primary key default gen_random_uuid(),
  notebook_id uuid not null references public.notebooks(id) on delete cascade,
  notebook_title text,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  shared_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  group_id uuid references public.groups(id) on delete set null,
  permission text not null default 'read' check (permission in ('read','edit')),
  allow_copy boolean not null default false,
  status text not null default 'pending' check (status in ('pending','accepted','declined')),
  created_at timestamptz default now(),
  unique (notebook_id, recipient_id)
);

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, display_name)
  values (new.id, lower(new.email), split_part(new.email,'@',1))
  on conflict (id) do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
for each row execute function public.handle_new_user();

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
create trigger nb_touch before update on public.notebooks for each row execute function public.touch_updated_at();
create trigger pg_touch before update on public.pages for each row execute function public.touch_updated_at();

create or replace function public.is_owner(nb uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from notebooks where id = nb and owner_id = auth.uid());
$$;
create or replace function public.can_read(nb uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from notebooks where id = nb and owner_id = auth.uid())
      or exists (select 1 from shares where notebook_id = nb and recipient_id = auth.uid() and status = 'accepted');
$$;
create or replace function public.can_edit(nb uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from notebooks where id = nb and owner_id = auth.uid())
      or exists (select 1 from shares where notebook_id = nb and recipient_id = auth.uid()
                 and status = 'accepted' and permission = 'edit');
$$;
create or replace function public.is_group_owner(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from groups where id = g and owner_id = auth.uid());
$$;
create or replace function public.is_group_member(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from group_members where group_id = g and user_id = auth.uid())
      or exists (select 1 from groups where id = g and owner_id = auth.uid());
$$;

alter table public.profiles enable row level security;
alter table public.notebooks enable row level security;
alter table public.pages enable row level security;
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.shares enable row level security;

create policy profiles_select on public.profiles for select to authenticated using (true);
create policy profiles_update on public.profiles for update to authenticated using (id = auth.uid());

create policy nb_select on public.notebooks for select to authenticated using (owner_id = auth.uid() or public.can_read(id));
create policy nb_insert on public.notebooks for insert to authenticated with check (owner_id = auth.uid());
create policy nb_update on public.notebooks for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy nb_delete on public.notebooks for delete to authenticated using (owner_id = auth.uid());

create policy pg_select on public.pages for select to authenticated using (public.can_read(notebook_id));
create policy pg_insert on public.pages for insert to authenticated with check (public.can_edit(notebook_id));
create policy pg_update on public.pages for update to authenticated using (public.can_edit(notebook_id)) with check (public.can_edit(notebook_id));
create policy pg_delete on public.pages for delete to authenticated using (public.can_edit(notebook_id));

create policy g_select on public.groups for select to authenticated using (owner_id = auth.uid() or public.is_group_member(id));
create policy g_insert on public.groups for insert to authenticated with check (owner_id = auth.uid());
create policy g_update on public.groups for update to authenticated using (owner_id = auth.uid());
create policy g_delete on public.groups for delete to authenticated using (owner_id = auth.uid());

create policy gm_select on public.group_members for select to authenticated using (public.is_group_member(group_id));
create policy gm_insert on public.group_members for insert to authenticated with check (public.is_group_owner(group_id));
create policy gm_delete on public.group_members for delete to authenticated using (public.is_group_owner(group_id) or user_id = auth.uid());

create policy sh_select on public.shares for select to authenticated
  using (recipient_id = auth.uid() or shared_by = auth.uid() or public.is_owner(notebook_id));
create policy sh_insert on public.shares for insert to authenticated
  with check (shared_by = auth.uid() and public.is_owner(notebook_id));
create policy sh_update on public.shares for update to authenticated using (public.is_owner(notebook_id));
create policy sh_delete on public.shares for delete to authenticated
  using (recipient_id = auth.uid() or public.is_owner(notebook_id));

create or replace function public.respond_share(sid uuid, accept boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  update shares set status = case when accept then 'accepted' else 'declined' end
  where id = sid and recipient_id = auth.uid();
end $$;

create or replace function public.copy_notebook(nb uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare src notebooks; new_id uuid;
begin
  select * into src from notebooks where id = nb;
  if not found then raise exception 'ไม่พบบันทึก'; end if;
  if not (src.owner_id = auth.uid() or exists (
      select 1 from shares where notebook_id = nb and recipient_id = auth.uid()
      and status = 'accepted' and allow_copy)) then
    raise exception 'ไม่ได้รับอนุญาตให้บันทึกสำเนา';
  end if;
  insert into notebooks (owner_id, type, title, cover_type, cover_color, cover_image)
  values (auth.uid(), src.type, src.title || ' (สำเนา)', src.cover_type, src.cover_color, src.cover_image)
  returning id into new_id;
  insert into pages (notebook_id, position, title, page_date, chapter, content)
  select new_id, position, title, page_date, chapter, content from pages where notebook_id = nb;
  return new_id;
end $$;

alter publication supabase_realtime add table public.notebooks, public.pages, public.shares;

insert into storage.buckets (id, name, public) values ('images', 'images', true) on conflict do nothing;
create policy img_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'images' and (storage.foldername(name))[1] = auth.uid()::text);
create policy img_select on storage.objects for select using (bucket_id = 'images');
create policy img_delete on storage.objects for delete to authenticated
  using (bucket_id = 'images' and (storage.foldername(name))[1] = auth.uid()::text);