-- wishcoin. dollar wishes. Run once, AFTER the Devnet gifting SQL.
begin;
alter table public.wishes add column if not exists goal_usd numeric(14,2) check (goal_usd > 0 and goal_usd <= 1000000);
alter table public.wishes add column if not exists token_address text check (char_length(token_address) <= 44);
alter table public.wishes alter column price_usd type numeric(38,18);  -- tiny token prices keep their digits
alter table public.gift_intents add column if not exists price_usd numeric(38,18);
alter table public.gift_intents add column if not exists priced_at timestamptz;
alter table public.gifts add column if not exists price_usd numeric(38,18);
alter table public.gifts add column if not exists usd_value numeric(20,6);

drop function if exists public.public_gifts(uuid);
create function public.public_gifts(p_recipient uuid)
returns table (wish_id uuid, token_symbol text, amount numeric, sender_name text, created_at timestamptz, usd_value numeric)
language sql stable security definer set search_path = '' as $$
  select g.wish_id, g.token_symbol, g.amount, coalesce(g.sender_name, 'Anonymous'), g.created_at, g.usd_value
  from public.gifts g join public.profiles p on p.id = g.recipient_id
  where g.recipient_id = p_recipient and g.network = 'devnet' and (p.is_public or p.id = (select auth.uid()))
  order by g.created_at desc limit 20
$$;

drop function if exists public.wish_totals(uuid);
create function public.wish_totals(p_recipient uuid)
returns table (wish_id uuid, token_symbol text, raised numeric, raised_usd numeric)
language sql stable security definer set search_path = '' as $$
  select g.wish_id, g.token_symbol, sum(g.amount), coalesce(sum(g.usd_value), 0)
  from public.gifts g join public.profiles p on p.id = g.recipient_id
  where g.recipient_id = p_recipient and g.network = 'devnet' and (p.is_public or p.id = (select auth.uid()))
  group by g.wish_id, g.token_symbol
$$;
revoke all on function public.public_gifts(uuid), public.wish_totals(uuid) from public;
grant execute on function public.public_gifts(uuid), public.wish_totals(uuid) to anon, authenticated;
commit;
