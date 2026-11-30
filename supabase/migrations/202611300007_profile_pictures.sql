create table public.profile_pictures (
  user_id uuid primary key references auth.users (id) on delete cascade,
  object_path text not null unique,
  updated_at timestamptz not null default now()
);

alter table public.profile_pictures enable row level security;
revoke all on public.profile_pictures from public, anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('profile-pictures', 'profile-pictures', false, 5242880,
  array['image/jpeg', 'image/png', 'image/webp']);

create policy "Users can upload their profile pictures"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'profile-pictures'
    and owner_id = (select auth.uid())::text
    and name ~ ('^' || (select auth.uid())::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  );
create function public.is_current_profile_picture(p_path text)
returns boolean language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.profile_pictures where object_path = p_path); $$;

create policy "Users can read their unlinked profile pictures"
  on storage.objects for select to authenticated
  using (bucket_id = 'profile-pictures' and owner_id = (select auth.uid())::text
    and not public.is_current_profile_picture(name));

create policy "Users can remove their profile pictures"
  on storage.objects for delete to authenticated
  using (bucket_id = 'profile-pictures' and owner_id = (select auth.uid())::text
    and not public.is_current_profile_picture(name));

create function public.set_profile_picture(p_path text)
returns text language plpgsql security definer set search_path = ''
as $$
declare requester uuid := (select auth.uid()); previous_path text;
begin
  if requester is null then raise exception 'Sign in to update your picture.'; end if;
  if p_path is null or p_path !~ ('^' || requester::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    or not exists (select 1 from storage.objects where bucket_id = 'profile-pictures'
      and name = p_path and owner_id = requester::text) then
    raise exception 'Picture is unavailable or does not belong to you.';
  end if;
  select object_path into previous_path from public.profile_pictures where user_id = requester;
  insert into public.profile_pictures (user_id, object_path) values (requester, p_path)
  on conflict (user_id) do update set object_path = excluded.object_path, updated_at = now();
  return previous_path;
end;
$$;

create function public.get_my_profile_picture()
returns text language sql stable security definer set search_path = ''
as $$ select object_path from public.profile_pictures where user_id = (select auth.uid()); $$;

create function public.get_community_picture_paths(p_message_ids uuid[])
returns table (message_id uuid, object_path text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then raise exception 'Sign in to view pictures.'; end if;
  if not public.is_chat_community_member() then raise exception 'You are not a community member.'; end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then raise exception 'Provide at most 100 message IDs.'; end if;
  return query
    select m.id, picture.object_path
    from public.chat_messages m
    join public.profile_pictures picture on picture.user_id = m.sender_id
    where m.id = any(p_message_ids) and m.channel = 'community'
      and (m.sender_id = (select auth.uid()) or not exists (
        select 1 from public.chat_support_agent agent where agent.user_id = m.sender_id
      ));
end;
$$;

create function public.can_read_profile_picture(p_path text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profile_pictures p
    where p.object_path = p_path and (
      p.user_id = (select auth.uid())
      or (public.is_chat_community_member()
        and not exists (select 1 from public.chat_support_agent where user_id = p.user_id)
        and exists (select 1 from public.chat_messages m where m.channel = 'community' and m.sender_id = p.user_id))
    )
  );
$$;

revoke all on function public.set_profile_picture(text), public.get_my_profile_picture(),
  public.get_community_picture_paths(uuid[]), public.can_read_profile_picture(text),
  public.is_current_profile_picture(text) from public, anon, authenticated;
grant execute on function public.set_profile_picture(text), public.get_my_profile_picture(),
  public.get_community_picture_paths(uuid[]), public.can_read_profile_picture(text),
  public.is_current_profile_picture(text) to authenticated;
