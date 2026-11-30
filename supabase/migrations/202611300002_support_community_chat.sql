create table public.chat_support_agent (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null unique references auth.users (id) on delete restrict
);

create table public.chat_community_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default now()
);

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('support', 'community')),
  customer_id uuid references auth.users (id) on delete restrict,
  sender_id uuid not null references auth.users (id) on delete restrict,
  body text not null default '' check (char_length(body) <= 4000),
  attachment_path text unique,
  attachment_name text,
  created_at timestamptz not null default now(),
  check ((channel = 'support' and customer_id is not null) or (channel = 'community' and customer_id is null)),
  check ((attachment_path is null) = (attachment_name is null)),
  check (length(trim(body)) > 0 or attachment_path is not null)
);

create index chat_messages_support_idx on public.chat_messages (customer_id, created_at, id) where channel = 'support';
create index chat_messages_community_idx on public.chat_messages (created_at, id) where channel = 'community';

alter table public.chat_support_agent enable row level security;
alter table public.chat_community_members enable row level security;
alter table public.chat_messages enable row level security;
revoke all on public.chat_support_agent, public.chat_community_members, public.chat_messages from public, anon, authenticated;

create function public.is_chat_support_agent()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.chat_support_agent where user_id = (select auth.uid()));
$$;

create function public.is_chat_community_member()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.is_chat_support_agent() or exists (
    select 1 from public.chat_community_members where user_id = (select auth.uid())
  );
$$;

create function public.get_chat_access()
returns table (is_agent boolean, is_community_member boolean, support_available boolean)
language sql stable security definer set search_path = ''
as $$
  select public.is_chat_support_agent(), public.is_chat_community_member(),
    exists (select 1 from public.chat_support_agent);
$$;

create function public.get_support_conversations()
returns table (customer_id uuid, display_name text, email text, last_message_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_chat_support_agent() then
    raise exception 'Only the support agent can view support conversations.';
  end if;
  return query
    select m.customer_id, p.display_name, u.email::text, max(m.created_at)
    from public.chat_messages m
    join auth.users u on u.id = m.customer_id
    join public.profiles p on p.id = m.customer_id
    where m.channel = 'support'
    group by m.customer_id, p.display_name, u.email
    order by max(m.created_at) desc;
end;
$$;

create function public.get_chat_community_members()
returns table (user_id uuid, display_name text, email text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_chat_support_agent() then
    raise exception 'Only the support agent can manage community members.';
  end if;
  return query
    select m.user_id, p.display_name, u.email::text
    from public.chat_community_members m
    join public.profiles p on p.id = m.user_id
    join auth.users u on u.id = m.user_id
    order by p.display_name nulls last, u.email;
end;
$$;

create function public.add_chat_community_member(p_email text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  member_id uuid;
begin
  if not public.is_chat_support_agent() then
    raise exception 'Only the support agent can manage community members.';
  end if;
  if p_email is null or length(trim(p_email)) = 0 then
    raise exception 'Enter the member email address.';
  end if;
  select id into member_id from auth.users where lower(email) = lower(trim(p_email));
  if member_id is null then
    raise exception 'No account was found with that email address.';
  end if;
  if member_id = (select auth.uid()) then
    raise exception 'The support agent already has community access.';
  end if;
  insert into public.chat_community_members (user_id) values (member_id)
  on conflict (user_id) do nothing;
end;
$$;

create function public.get_chat_messages(
  p_channel text, p_customer_id uuid default null,
  p_before_created_at timestamptz default null, p_before_id uuid default null
)
returns table (
  id uuid, body text, attachment_path text, attachment_name text,
  created_at timestamptz, is_mine boolean, sender_label text
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  requester uuid := (select auth.uid());
  target_customer uuid;
begin
  if requester is null then
    raise exception 'Sign in to use chat.';
  end if;
  if (p_before_created_at is null) <> (p_before_id is null) then
    raise exception 'Invalid message cursor.';
  end if;
  if p_channel = 'support' then
    if not exists (select 1 from public.chat_support_agent) then
      raise exception 'Support chat is not configured yet.';
    end if;
    if public.is_chat_support_agent() then
      if p_customer_id is null then
        raise exception 'Choose a support conversation.';
      end if;
      target_customer := p_customer_id;
    else
      if p_customer_id is not null and p_customer_id <> requester then
        raise exception 'You cannot access this support conversation.';
      end if;
      target_customer := requester;
    end if;
  elsif p_channel = 'community' then
    if not public.is_chat_community_member() then
      raise exception 'You are not a community member.';
    end if;
    if p_customer_id is not null then
      raise exception 'Community messages do not have a customer.';
    end if;
  else
    raise exception 'Unsupported chat channel.';
  end if;

  return query
    select m.id, m.body, m.attachment_path, m.attachment_name, m.created_at,
      m.sender_id = requester,
      case
        when m.channel = 'support' and m.sender_id <> m.customer_id then 'Support'
        when m.channel = 'support' and not public.is_chat_support_agent() then 'You'
        when m.channel = 'community' and m.sender_id = (select user_id from public.chat_support_agent) then 'Support'
        else coalesce(nullif(trim(p.display_name), ''), 'Member')
      end
    from public.chat_messages m
    join public.profiles p on p.id = m.sender_id
    where m.channel = p_channel
      and (p_channel = 'community' or m.customer_id = target_customer)
      and (p_before_created_at is null or (m.created_at, m.id) < (p_before_created_at, p_before_id))
    order by m.created_at desc, m.id desc
    limit 100;
end;
$$;

create function public.send_chat_message(
  p_channel text, p_customer_id uuid, p_body text,
  p_attachment_path text default null, p_attachment_name text default null
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  requester uuid := (select auth.uid());
  target_customer uuid;
  message_id uuid;
begin
  if requester is null then
    raise exception 'Sign in to use chat.';
  end if;
  if p_channel = 'support' then
    if not exists (select 1 from public.chat_support_agent) then
      raise exception 'Support chat is not configured yet.';
    end if;
    if public.is_chat_support_agent() then
      if p_customer_id is null or not exists (
        select 1 from public.chat_messages where channel = 'support' and customer_id = p_customer_id
      ) then
        raise exception 'Choose an existing support conversation.';
      end if;
      target_customer := p_customer_id;
    else
      if p_customer_id is not null and p_customer_id <> requester then
        raise exception 'You cannot access this support conversation.';
      end if;
      target_customer := requester;
    end if;
  elsif p_channel = 'community' then
    if not public.is_chat_community_member() then
      raise exception 'You are not a community member.';
    end if;
    if p_customer_id is not null then
      raise exception 'Community messages do not have a customer.';
    end if;
  else
    raise exception 'Unsupported chat channel.';
  end if;

  if length(coalesce(p_body, '')) > 4000 then
    raise exception 'Messages must be 4000 characters or fewer.';
  end if;
  if (p_attachment_path is null) <> (p_attachment_name is null) then
    raise exception 'Invalid attachment.';
  end if;
  if length(trim(coalesce(p_body, ''))) = 0 and p_attachment_path is null then
    raise exception 'Enter a message or attach a file.';
  end if;
  if p_attachment_path is not null then
    if length(trim(p_attachment_name)) = 0 or length(p_attachment_name) > 255
      or p_attachment_path !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or not exists (
        select 1 from storage.objects
        where bucket_id = 'chat-attachments' and name = p_attachment_path
          and owner_id = requester::text
      ) then
      raise exception 'Attachment is unavailable or does not belong to you.';
    end if;
  end if;

  insert into public.chat_messages (channel, customer_id, sender_id, body, attachment_path, attachment_name)
  values (p_channel, target_customer, requester, trim(coalesce(p_body, '')), p_attachment_path, p_attachment_name)
  returning id into message_id;
  return message_id;
end;
$$;

create function public.can_read_chat_attachment(p_path text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.chat_messages m
    where m.attachment_path = p_path
      and (
        (m.channel = 'support' and (m.customer_id = (select auth.uid()) or public.is_chat_support_agent()))
        or (m.channel = 'community' and public.is_chat_community_member())
      )
  );
$$;

create function public.is_unlinked_chat_attachment(p_path text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select not exists (select 1 from public.chat_messages where attachment_path = p_path);
$$;

revoke all on function public.is_chat_support_agent(), public.is_chat_community_member(),
  public.get_chat_access(), public.get_support_conversations(), public.get_chat_community_members(),
  public.add_chat_community_member(text), public.get_chat_messages(text, uuid, timestamptz, uuid),
  public.send_chat_message(text, uuid, text, text, text),
  public.can_read_chat_attachment(text), public.is_unlinked_chat_attachment(text)
  from public, anon;
grant execute on function public.is_chat_support_agent(), public.is_chat_community_member(),
  public.get_chat_access(), public.get_support_conversations(), public.get_chat_community_members(),
  public.add_chat_community_member(text), public.get_chat_messages(text, uuid, timestamptz, uuid),
  public.send_chat_message(text, uuid, text, text, text),
  public.can_read_chat_attachment(text), public.is_unlinked_chat_attachment(text)
  to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('chat-attachments', 'chat-attachments', false, 5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

create policy "Users can upload chat attachments"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and owner_id = (select auth.uid())::text
    and name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  );
create policy "Users can read unlinked chat attachments"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'chat-attachments' and owner_id = (select auth.uid())::text
    and public.is_unlinked_chat_attachment(name)
  );
create policy "Users can remove unlinked chat attachments"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'chat-attachments' and owner_id = (select auth.uid())::text
    and public.is_unlinked_chat_attachment(name)
  );
