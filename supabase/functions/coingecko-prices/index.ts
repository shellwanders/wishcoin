// wishcoin. CoinGecko Pro price proxy
// Deploy as Supabase Edge Function: coingecko-prices
// Configure secret: COINGECKO_PRO_API_KEY (never expose it in index.html)
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const isAddress = (v: unknown): v is string => typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);

// Short in-memory cache to save API credits.
const cache = new Map<string, { at: number; data: any }>();
async function cached(path: string, apiKey: string) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  const res = await fetch("https://pro-api.coingecko.com/api/v3" + path, {
    headers: { "x-cg-pro-api-key": apiKey, "accept": "application/json" },
  });
  if (!res.ok) throw new Error("CoinGecko HTTP " + res.status);
  const data = await res.json();
  if (cache.size > 200) cache.clear();
  cache.set(path, { at: Date.now(), data });
  return data;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const apiKey = Deno.env.get("COINGECKO_PRO_API_KEY");
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "CoinGecko Pro key is not configured on the server." }), {
      status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const body = await req.json().catch(() => ({}));
  const send = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

  try {
    // Top 24h gainers on Solana. Floors on liquidity, volume and pool age filter out the thinnest pools.
    if (body?.action === "gainers") {
      const data = await cached("/onchain/pools/megafilter?networks=solana&sort=h24_price_change_percentage_desc" +
        "&reserve_in_usd_min=250000&h24_volume_usd_min=100000&pool_created_hour_min=24&include=base_token&page=1", apiKey);
      const info = new Map((data.included || []).map((i: any) => [i.id, i.attributes]));
      const skip = new Set(["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
      const gainers: any[] = [];
      for (const pool of data.data || []) {
        const token: any = info.get(pool.relationships?.base_token?.data?.id);
        const change = Number(pool.attributes.price_change_percentage?.h24);
        if (!token || skip.has(token.address) || !(change > 0)) continue;
        skip.add(token.address); // one row per token
        gainers.push({
          address: token.address, name: token.name, symbol: token.symbol, image: token.image_url,
          price_usd: Number(pool.attributes.base_token_price_usd), change_24h: change,
          liquidity_usd: Number(pool.attributes.reserve_in_usd),
        });
        if (gainers.length === 5) break;
      }
      return send({ gainers });
    }

    // Any Solana token: search by name, symbol or address, then read price and liquidity.
    if (body?.action === "search" || body?.action === "tokens") {
      let addresses: string[] = Array.isArray(body.addresses) ? body.addresses : [];
      if (body.action === "search") {
        const query = String(body.query || "").trim().slice(0, 60);
        if (query.length < 2) return send({ tokens: [] });
        if (isAddress(query)) addresses = [query];
        else {
          const found = await cached(`/onchain/search/pools?network=solana&include=base_token&query=${encodeURIComponent(query)}`, apiKey);
          addresses = (found.data || []).map((p: any) => String(p.relationships?.base_token?.data?.id || "").replace(/^solana_/, ""));
        }
      }
      addresses = [...new Set(addresses.filter(isAddress))].slice(0, body.action === "search" ? 8 : 30);
      if (!addresses.length) return send({ tokens: [] });
      const data = await cached(`/onchain/networks/solana/tokens/multi/${[...addresses].sort().join(",")}`, apiKey);
      const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
      const tokens = (data.data || []).map((t: any) => ({
        address: t.attributes.address,
        name: t.attributes.name,
        symbol: t.attributes.symbol,
        image: t.attributes.image_url,
        coingecko_id: t.attributes.coingecko_coin_id,
        price_usd: num(t.attributes.price_usd),
        liquidity_usd: num(t.attributes.total_reserve_in_usd),
        volume_24h_usd: num(t.attributes.volume_usd?.h24),
      })).sort((a: any, b: any) => (b.liquidity_usd || 0) - (a.liquidity_usd || 0));
      return send({ tokens });
    }

    const url = new URL("https://pro-api.coingecko.com/api/v3/coins/markets");
    url.search = new URLSearchParams({
      vs_currency: "usd",
      ids: "solana,usd-coin",
      order: "market_cap_desc",
      per_page: "2",
      page: "1",
      sparkline: "false",
    }).toString();

    const upstream = await fetch(url, {
      headers: { "x-cg-pro-api-key": apiKey, "accept": "application/json" },
    });
    if (!upstream.ok) {
      const detail = await upstream.text();
      console.error("CoinGecko upstream error", upstream.status, detail.slice(0, 500));
      return new Response(JSON.stringify({ error: "CoinGecko price request failed", upstream_status: upstream.status }), {
        status: 502, headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    const rows = await upstream.json();
    const coins = rows
      .filter((c: any) => c.id === "solana" || c.id === "usd-coin")
      .map((c: any) => ({
        id: c.id,
        name: c.name,
        symbol: c.symbol,
        image: c.image,
        current_price: c.current_price,
        price_change_percentage_24h: c.price_change_percentage_24h,
        last_updated: c.last_updated,
      }));

    return new Response(JSON.stringify({ coins, source: "CoinGecko Pro", fetched_at: new Date().toISOString() }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "public, max-age=30" },
    });
  } catch (error) {
    console.error("CoinGecko proxy error", error);
    return new Response(JSON.stringify({ error: "Unable to retrieve market prices." }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
