create function public.add_new_user_to_chat_community()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.chat_community_members (user_id)
  values (new.id)
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke all on function public.add_new_user_to_chat_community() from public, anon, authenticated;

create trigger on_auth_user_created_chat_community
after insert on auth.users
for each row execute function public.add_new_user_to_chat_community();

insert into public.chat_community_members (user_id)
select id from auth.users
on conflict (user_id) do nothing;
