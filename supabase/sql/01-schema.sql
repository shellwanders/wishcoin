-- wishcoin. database setup — run once in Supabase SQL Editor
create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,24}$'),
  display_name text not null default 'wishcoin user' check (char_length(display_name) <= 40),
  bio text not null default '' check (char_length(bio) <= 180),
  solana_wallet text,
  is_public boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.wishes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  coin_id text not null,
  coin_name text not null,
  coin_symbol text not null,
  coin_image text,
  target_amount numeric(30,10) not null check (target_amount > 0),
  price_usd numeric(24,8) not null default 0 check (price_usd >= 0),
  created_at timestamptz not null default now()
);

-- Gift records are reserved for the verified server-side blockchain flow.
create table if not exists public.gifts (
  id uuid primary key default gen_random_uuid(),
  wish_id uuid not null references public.wishes(id) on delete restrict,
  recipient_id uuid not null references public.profiles(id) on delete restrict,
  sender_wallet text not null,
  recipient_wallet text not null,
  token_mint text,
  token_symbol text not null default 'SOL',
  amount numeric(30,10) not null check (amount > 0),
  signature text not null unique,
  network text not null default 'mainnet-beta',
  status text not null default 'confirmed' check (status in ('confirmed')),
  created_at timestamptz not null default now()
);

create index if not exists wishes_user_created_idx on public.wishes(user_id, created_at desc);
create index if not exists gifts_recipient_created_idx on public.gifts(recipient_id, created_at desc);
create index if not exists gifts_wish_idx on public.gifts(wish_id);

alter table public.profiles enable row level security;
alter table public.wishes enable row level security;
alter table public.gifts enable row level security;

-- Remove broad defaults, then grant only what the browser app needs.
revoke all on public.profiles, public.wishes, public.gifts from anon, authenticated;
grant select on public.profiles to anon, authenticated;
grant insert, update on public.profiles to authenticated;
grant select on public.wishes to anon, authenticated;
grant insert, delete on public.wishes to authenticated;
grant select on public.gifts to authenticated;

 drop policy if exists "Public profiles are visible" on public.profiles;
create policy "Public profiles are visible" on public.profiles for select to anon, authenticated using (is_public = true or (select auth.uid()) = id);
drop policy if exists "Users insert own profile" on public.profiles;
create policy "Users insert own profile" on public.profiles for insert to authenticated with check ((select auth.uid()) = id);
drop policy if exists "Users update own profile" on public.profiles;
create policy "Users update own profile" on public.profiles for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

drop policy if exists "Public can view wishes of public profiles" on public.wishes;
create policy "Public can view wishes of public profiles" on public.wishes for select to anon, authenticated using (exists (select 1 from public.profiles p where p.id = wishes.user_id and (p.is_public = true or p.id = (select auth.uid()))));
drop policy if exists "Users insert own wishes" on public.wishes;
create policy "Users insert own wishes" on public.wishes for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "Users delete own wishes" on public.wishes;
create policy "Users delete own wishes" on public.wishes for delete to authenticated using ((select auth.uid()) = user_id);

-- No browser role can create or alter gift records. Only a trusted server function
-- using the Supabase service role can write verified on-chain gifts.
drop policy if exists "Gift sender or recipient can view gifts" on public.gifts;
create policy "Gift sender or recipient can view gifts" on public.gifts for select to authenticated using ((select auth.uid()) in (recipient_id));
revoke insert, update, delete on public.gifts from anon, authenticated;

-- Automatically create a profile on signup. Username is a temporary unique handle;
-- users can change it later in Edit Profile.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare base_name text;
begin
  base_name := 'user' || substr(replace(new.id::text, '-', ''), 1, 12);
  insert into public.profiles(id, username, display_name)
  values(new.id, lower(base_name), coalesce(nullif(new.raw_user_meta_data->>'display_name',''), split_part(new.email,'@',1), 'wishcoin user'))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_wishcoin on auth.users;
create trigger on_auth_user_created_wishcoin after insert on auth.users for each row execute procedure public.handle_new_user();
