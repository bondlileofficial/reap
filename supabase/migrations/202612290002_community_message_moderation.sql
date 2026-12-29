create table public.moderated_community_messages (
  message_id uuid primary key,
  reviewer_id uuid not null references auth.users(id),
  attachment_path text,
  deleted_at timestamptz not null default now()
);

create index moderated_community_messages_attachment_idx on public.moderated_community_messages (attachment_path);

alter table public.moderated_community_messages enable row level security;
revoke all on public.moderated_community_messages from public, anon, authenticated;

create function public.delete_community_message(p_message_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_attachment text;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;

  delete from public.chat_messages
  where id = p_message_id and channel = 'community'
  returning attachment_path into deleted_attachment;
  if not found then
    raise exception 'Community message not found.';
  end if;

  insert into public.moderated_community_messages (message_id, reviewer_id, attachment_path)
  values (p_message_id, (select auth.uid()), deleted_attachment);
  delete from public.notifications where kind = 'community_message' and source_id = p_message_id;
  return deleted_attachment;
end;
$$;

create function public.existing_community_message_ids(p_message_ids uuid[])
returns table (message_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_chat_community_member() then
    raise exception 'You are not a community member.';
  end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then
    raise exception 'Provide at most 100 message IDs.';
  end if;
  return query select message.id from public.chat_messages message
    where message.channel = 'community' and message.id = any(p_message_ids);
end;
$$;

create function public.can_remove_moderated_chat_attachment(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_transaction_reviewer()
    and exists (select 1 from public.moderated_community_messages where attachment_path = p_path)
    and not exists (select 1 from public.chat_messages where attachment_path = p_path);
$$;

create function public.pending_moderated_chat_attachments()
returns table (path text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;
  return query
    select moderated.attachment_path
    from public.moderated_community_messages moderated
    join storage.objects object on object.bucket_id = 'chat-attachments' and object.name = moderated.attachment_path
    where not exists (select 1 from public.chat_messages message where message.attachment_path = moderated.attachment_path)
    group by moderated.attachment_path
    order by min(moderated.deleted_at)
    limit 100;
end;
$$;

revoke all on function public.delete_community_message(uuid), public.existing_community_message_ids(uuid[]),
  public.can_remove_moderated_chat_attachment(text), public.pending_moderated_chat_attachments() from public, anon;
grant execute on function public.delete_community_message(uuid), public.existing_community_message_ids(uuid[]),
  public.can_remove_moderated_chat_attachment(text), public.pending_moderated_chat_attachments() to authenticated;

create policy "Reviewers can read moderated chat attachments"
  on storage.objects for select to authenticated
  using (bucket_id = 'chat-attachments' and public.can_remove_moderated_chat_attachment(name));
create policy "Reviewers can remove moderated chat attachments"
  on storage.objects for delete to authenticated
  using (bucket_id = 'chat-attachments' and public.can_remove_moderated_chat_attachment(name));