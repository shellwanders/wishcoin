-- wishcoin. Devnet gifting. Run once in Supabase SQL Editor (safe to run again).
-- Run 01-schema.sql and 02-avatars.sql first.
begin;

-- A gift the sender is about to make. Written only by the solana-gifts function.
create table if not exists public.gift_intents (
  id uuid primary key default gen_random_uuid(),
  wish_id uuid not null references public.wishes(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  sender_wallet text not null,
  recipient_wallet text not null,
  token_mint text,
  token_symbol text not null check (token_symbol in ('SOL','USDC')),
  amount numeric(30,10) not null check (amount > 0),
  reference text not null unique,
  sender_name text,               -- null means anonymous
  created_at timestamptz not null default now()
);
create index if not exists gift_intents_sender_idx on public.gift_intents(sender_wallet, created_at desc);

alter table public.gifts add column if not exists intent_id uuid unique;
alter table public.gifts add column if not exists sender_name text;

-- Browsers get no direct access: wallets and signatures stay private.
alter table public.gift_intents enable row level security;
revoke all on public.gift_intents from anon, authenticated;
revoke all on public.gifts from anon, authenticated;
drop policy if exists "Gift sender or recipient can view gifts" on public.gifts;

grant select, insert on public.gift_intents to service_role;
grant select, insert on public.gifts to service_role;
grant select on public.profiles, public.wishes to service_role;

-- Public gift history: safe columns only.
create or replace function public.public_gifts(p_recipient uuid)
returns table (wish_id uuid, token_symbol text, amount numeric, sender_name text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select g.wish_id, g.token_symbol, g.amount, coalesce(g.sender_name, 'Anonymous'), g.created_at
  from public.gifts g
  join public.profiles p on p.id = g.recipient_id
  where g.recipient_id = p_recipient and g.network = 'devnet'
    and (p.is_public or p.id = (select auth.uid()))
  order by g.created_at desc
  limit 20
$$;

-- Funded amount per wish, calculated from verified gifts only.
create or replace function public.wish_totals(p_recipient uuid)
returns table (wish_id uuid, token_symbol text, raised numeric)
language sql stable security definer set search_path = '' as $$
  select g.wish_id, g.token_symbol, sum(g.amount)
  from public.gifts g
  join public.profiles p on p.id = g.recipient_id
  where g.recipient_id = p_recipient and g.network = 'devnet'
    and (p.is_public or p.id = (select auth.uid()))
  group by g.wish_id, g.token_symbol
$$;

-- Number of different sending wallets (the addresses are not returned).
create or replace function public.gifter_count(p_recipient uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select count(distinct g.sender_wallet)
  from public.gifts g
  join public.profiles p on p.id = g.recipient_id
  where g.recipient_id = p_recipient and g.network = 'devnet'
    and (p.is_public or p.id = (select auth.uid()))
$$;

revoke all on function public.public_gifts(uuid), public.wish_totals(uuid), public.gifter_count(uuid) from public;
grant execute on function public.public_gifts(uuid), public.wish_totals(uuid), public.gifter_count(uuid) to anon, authenticated;

commit;
