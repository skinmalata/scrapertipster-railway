-- Telegram AI support assistant conversation log (Supabase)
-- Run in Supabase SQL editor.

create table if not exists public.telegram_support_messages (
  id bigserial primary key,
  chat_id text not null,
  role text not null check (role in ('user','assistant','system')),
  content text not null,
  username text,
  full_name text,
  telegram_message_id bigint,
  created_at timestamptz not null default now()
);

create index if not exists telegram_support_messages_chat_id_created_at_idx
  on public.telegram_support_messages (chat_id, created_at desc);

alter table public.telegram_support_messages enable row level security;
-- No public policies: server uses service role key.
