// wishcoin. Devnet gift verifier. Deploy as Supabase Edge Function: solana-gifts
// Turn "Verify JWT" OFF so signed-out visitors can send anonymous gifts.
// Uses the COINGECKO_PRO_API_KEY secret you already set, to value each gift in USD.
import { createClient } from "npm:@supabase/supabase-js@2";
import bs58 from "npm:bs58@6.0.0";

// Fixed to Devnet on purpose. Moving to Mainnet needs a reviewed code change.
const RPC_URL = "https://api.devnet.solana.com";
const NETWORK = "devnet";
const TOKENS: Record<string, { symbol: string; mint: string | null; decimals: number; min: bigint }> = {
  "solana": { symbol: "SOL", mint: null, decimals: 9, min: 1_000_000n }, // 0.001 SOL
  "usd-coin": { symbol: "USDC", mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6, min: 10_000n }, // 0.01
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function serverKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  return (keys && JSON.parse(keys).default) || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}

function isAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  try { return bs58.decode(value).length === 32; } catch { return false; }
}

function toUnits(text: unknown, decimals: number): bigint | null {
  if (typeof text !== "string" || !/^\d{1,7}(\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > decimals) return null;
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}

const CG = "https://pro-api.coingecko.com/api/v3";
const PRICE_IDS: Record<string, string> = { SOL: "solana", USDC: "usd-coin" };

async function coingecko(path: string) {
  const res = await fetch(CG + path, { headers: { "x-cg-pro-api-key": Deno.env.get("COINGECKO_PRO_API_KEY") || "" } });
  if (!res.ok) throw new Error("CoinGecko HTTP " + res.status);
  return await res.json();
}

async function livePrice(symbol: string): Promise<number | null> {
  try {
    const id = PRICE_IDS[symbol];
    const price = (await coingecko(`/simple/price?ids=${id}&vs_currencies=usd`))?.[id]?.usd;
    return price > 0 ? price : null;
  } catch (error) { console.error(error); return null; }
}

// The price when the payment happened: the quote shown to the sender if the payment
// followed it within 5 minutes, otherwise CoinGecko history nearest the block time.
async function priceAtPayment(intent: any, blockTime: number | null): Promise<number | null> {
  if (!blockTime) return null;
  const delay = blockTime - Date.parse(intent.priced_at) / 1000;
  if (intent.price_usd && delay >= -60 && delay <= 300) return Number(intent.price_usd);
  try {
    const id = PRICE_IDS[intent.token_symbol];
    const data = await coingecko(`/coins/${id}/market_chart/range?vs_currency=usd&from=${blockTime - 3600}&to=${blockTime + 600}`);
    let best: number[] | null = null;
    for (const point of data.prices || []) {
      if (!best || Math.abs(point[0] / 1000 - blockTime) < Math.abs(best[0] / 1000 - blockTime)) best = point;
    }
    return best && best[1] > 0 ? best[1] : null;
  } catch (error) { console.error(error); return null; }
}

async function rpc(method: string, params: unknown[]) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error("Solana RPC HTTP " + res.status);
  const json = await res.json();
  if (json.error) throw new Error("Solana RPC: " + json.error.message);
  return json.result;
}

// Returns null when the transaction matches the intent, otherwise the reason it does not.
function checkTransaction(tx: any, intent: any): string | null {
  if (!tx?.meta || tx.meta.err) return "Transaction failed on-chain.";
  const keys = tx.transaction.message.accountKeys;
  const index = (address: string) => keys.findIndex((k: any) => k.pubkey === address);

  if (index(intent.reference) < 0) return "Transaction is not linked to this gift.";
  const sender = index(intent.sender_wallet);
  if (sender < 0 || !keys[sender].signer) return "Sender did not sign this transaction.";

  const token = Object.values(TOKENS).find((t) => t.symbol === intent.token_symbol)!;
  const expected = toUnits(String(intent.amount).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""), token.decimals);
  if (expected === null) return "Stored amount is invalid.";

  if (!token.mint) {
    const to = index(intent.recipient_wallet);
    if (to < 0) return "Recipient is not in this transaction.";
    const received = BigInt(tx.meta.postBalances[to]) - BigInt(tx.meta.preBalances[to]);
    const spent = BigInt(tx.meta.preBalances[sender]) - BigInt(tx.meta.postBalances[sender]);
    if (received !== expected) return "Recipient did not receive the expected SOL amount.";
    if (spent < expected) return "Sender did not pay this amount.";
    return null;
  }

  // USDC: compare balances of the exact mint, grouped by wallet owner.
  const change = (owner: string) => {
    const sum = (list: any[]) => (list || [])
      .filter((b) => b.mint === token.mint && b.owner === owner)
      .reduce((total, b) => total + BigInt(b.uiTokenAmount.amount), 0n);
    return sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
  };
  if (change(intent.recipient_wallet) !== expected) return "Recipient did not receive the expected test USDC.";
  if (change(intent.sender_wallet) !== -expected) return "Sender did not pay this amount.";
  return null;
}

async function createIntent(db: any, req: Request, body: any) {
  const { wish_id, amount, sender_wallet, anonymous } = body;
  if (typeof wish_id !== "string" || !/^[0-9a-f-]{36}$/i.test(wish_id)) return reply({ error: "Invalid wish." }, 400);
  if (!isAddress(sender_wallet)) return reply({ error: "Invalid sender wallet." }, 400);

  const { data: wish, error } = await db.from("wishes").select("id,user_id,coin_id,goal_usd").eq("id", wish_id).maybeSingle();
  if (error) throw error;
  // Dollar wishes accept SOL or USDC. Older wishes accept only their own coin.
  const token = !wish ? undefined
    : wish.goal_usd ? Object.values(TOKENS).find((t) => t.symbol === body.pay_with)
    : TOKENS[wish.coin_id];
  if (!token) return reply({ error: "This wish cannot receive gifts." }, 400);

  const { data: owner, error: ownerError } = await db.from("profiles")
    .select("id,solana_wallet,is_public").eq("id", wish.user_id).maybeSingle();
  if (ownerError) throw ownerError;
  if (!owner?.is_public) return reply({ error: "This profile is not public." }, 403);
  if (!isAddress(owner.solana_wallet)) return reply({ error: "The recipient has no valid Solana address." }, 400);
  if (owner.solana_wallet === sender_wallet) return reply({ error: "You cannot gift your own wallet." }, 400);

  const units = toUnits(amount, token.decimals);
  if (units === null || units < token.min) return reply({ error: `Enter a valid amount of ${token.symbol} (minimum ${token.symbol === "SOL" ? "0.001" : "0.01"}).` }, 400);

  // A name is shown only for signed-in senders and comes from their profile, not from the request.
  let senderName: string | null = null;
  if (anonymous === false) {
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer /i, "");
    const { data: auth } = await db.auth.getUser(jwt);
    if (!auth?.user) return reply({ error: "Log in to gift with your name, or gift anonymously." }, 401);
    const { data: me } = await db.from("profiles").select("display_name,username").eq("id", auth.user.id).maybeSingle();
    if (!me) return reply({ error: "Create your profile first, or gift anonymously." }, 400);
    senderName = `${me.display_name} (@${me.username})`;
  }

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const { count, error: countError } = await db.from("gift_intents")
    .select("id", { count: "exact", head: true }).eq("sender_wallet", sender_wallet).gte("created_at", hourAgo);
  if (countError) throw countError;
  if ((count ?? 0) >= 20) return reply({ error: "Too many attempts. Try again later." }, 429);

  const price = await livePrice(token.symbol);
  if (wish.goal_usd && !price) return reply({ error: "Live price unavailable, so nothing was sent. Try again shortly." }, 503);

  const reference = bs58.encode(crypto.getRandomValues(new Uint8Array(32)));
  const { data: intent, error: insertError } = await db.from("gift_intents").insert({
    wish_id, recipient_id: owner.id, sender_wallet, recipient_wallet: owner.solana_wallet,
    token_mint: token.mint, token_symbol: token.symbol, amount, reference, sender_name: senderName,
    price_usd: price, priced_at: new Date().toISOString(),
  }).select("id").single();
  if (insertError) throw insertError;

  return reply({
    intent_id: intent.id, reference, recipient_wallet: owner.solana_wallet,
    price_usd: price, usd_value: price ? Number(amount) * price : null,
    token_symbol: token.symbol, token_mint: token.mint, decimals: token.decimals, base_units: units.toString(),
  });
}

async function verifyIntent(db: any, body: any) {
  const { intent_id } = body;
  if (typeof intent_id !== "string" || !/^[0-9a-f-]{36}$/i.test(intent_id)) return reply({ error: "Invalid gift." }, 400);

  const { data: done, error: doneError } = await db.from("gifts").select("id").eq("intent_id", intent_id).maybeSingle();
  if (doneError) throw doneError;
  if (done) return reply({ status: "verified" });

  const { data: intent, error } = await db.from("gift_intents").select("*").eq("id", intent_id).maybeSingle();
  if (error) throw error;
  if (!intent) return reply({ error: "Gift not found. The wish may have been deleted." }, 404);

  // Find the payment by its one-time reference. The browser is never trusted for this.
  const found = await rpc("getSignaturesForAddress", [intent.reference, { limit: 10, commitment: "finalized" }]);
  let reason: string | null = null;
  for (const { signature } of [...found].reverse()) {
    const tx = await rpc("getTransaction", [signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }]);
    if (!tx) continue;
    reason = checkTransaction(tx, intent);
    if (reason) continue;

    const price = await priceAtPayment(intent, tx.blockTime);
    // Never record a gift to a dollar wish without a dollar value; try again later.
    if (!price) {
      const { data: wish, error: wishError } = await db.from("wishes").select("goal_usd").eq("id", intent.wish_id).maybeSingle();
      if (wishError) throw wishError;
      if (wish?.goal_usd) return reply({ status: "pending" });
    }

    const { error: saveError } = await db.from("gifts").insert({
      intent_id: intent.id, wish_id: intent.wish_id, recipient_id: intent.recipient_id,
      sender_wallet: intent.sender_wallet, recipient_wallet: intent.recipient_wallet,
      token_mint: intent.token_mint, token_symbol: intent.token_symbol, amount: intent.amount,
      sender_name: intent.sender_name, signature, network: NETWORK,
      price_usd: price, usd_value: price ? Math.round(Number(intent.amount) * price * 1e6) / 1e6 : null,
    });
    // 23505 = already recorded (unique signature or intent), so it is never counted twice.
    if (saveError && saveError.code !== "23505") throw saveError;
    return reply({ status: "verified" });
  }
  return reply(reason ? { status: "rejected", reason } : { status: "pending" });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const db = createClient(Deno.env.get("SUPABASE_URL")!, serverKey(), { auth: { persistSession: false } });
    if (body?.action === "create") return await createIntent(db, req, body);
    if (body?.action === "verify") return await verifyIntent(db, body);
    return reply({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("solana-gifts", error);
    return reply({ error: "Gift service error. Please try again." }, 500);
  }
});
