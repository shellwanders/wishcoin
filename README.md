# wishcoin.

Wish for a Solana token in dollars, share one link, and receive SOL or USDC gifts checked on-chain. Built for the Long Tail hackathon (Consumer Apps track). **Devnet only, test tokens.**

- Live demo: https://solar-cyan-narwhal-55.hostingersite.com/
- Demo video: https://youtu.be/dTpWU2-VoKo

## How CoinGecko API is used
- Searches Solana tokens when you make a wish
- Supplies token prices to turn a dollar goal into a token amount
- Supplies liquidity for a risk label (liquidity only, not a safety check)
- Lists top 24h gainers on Solana, filtered by liquidity and volume (not financial advice)
- Shows SOL and USDC prices for gift values

Endpoints used:
- `/onchain/search/pools`
- `/onchain/networks/solana/tokens/multi/{addresses}`
- `/onchain/pools/megafilter`
- `/coins/markets`
- `/simple/price`
- `/coins/{id}/market_chart/range`

The API key stays in Supabase Edge Functions. Prices are never treated as proof of payment.

Data provided by [CoinGecko](https://www.coingecko.com)

## How Solana is used
- The gifter connects a wallet and signs a SOL or USDC transfer on Devnet with a one-time reference
- A server function checks the finalized transaction: signer, recipient, token and exact amount
- Each transaction counts once

## Stack
Static `index.html`, Supabase (auth, database, storage, Edge Functions), Solana web3.js.

## Setup
1. Create a Supabase project.
2. In the SQL Editor, run the files in `supabase/sql/` in number order.
3. Set the secret `COINGECKO_PRO_API_KEY` (see `.env.example`).
4. Deploy the Edge Functions `coingecko-prices` and `solana-gifts` with JWT verification off (see `supabase/config.toml`).
5. In `index.html`, replace `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` with your own. Both are placeholders in this repo. The publishable key is meant to be public. Never use a secret or service-role key here.
6. Enable email sign-in, set your site URL, and upload `index.html` to any static host.
7. To test, use Devnet SOL from https://faucet.solana.com and Devnet USDC from https://faucet.circle.com.

## Screenshots
![Wishlist](docs/wishlist.png.png)
![Token search with risk label](docs/search.png.png)
![Sending a gift](docs/gift.png.png)
![Verified gift history](docs/history.png.png)

## Built from 1 December
The whole project was built from 1 December 2026.

## Known limits
- Devnet only
- Gifts can be anonymous in the app, but transactions are public on-chain
- Rate limit is per sender wallet only
- Pending gifts are rechecked only when the sender returns
