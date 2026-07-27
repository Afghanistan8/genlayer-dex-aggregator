export const runtime = "nodejs";
// Server-side state reader.
//
// All reads happen here, in Node, because genlayer-js `readContract` is
// unreliable in the browser against hosted studionet. This is the same
// environment the `genlayer call` CLI runs in, which we know works.
//
// Address arguments are encoded as CalldataAddress â€” passing a hex string
// fails with "Missing or invalid parameters / execution failed".
//
// A small in-memory cache keeps us under studionet's 500 req/hour limit.

import { getServerClient, addr } from "@/config/genlayer";
import { CONTRACTS } from "@/config/contracts";

export const dynamic = "force-dynamic";

type ReadResult = { value: string | null; error?: string };

const CACHE_MS = 8000;
const cache = new Map<string, { at: number; body: unknown }>();

async function readOne(
  client: ReturnType<typeof getServerClient>,
  address: `0x${string}`,
  functionName: string,
  args: unknown[] = []
): Promise<ReadResult> {
  try {
    const raw = await client.readContract({ address, functionName, args } as never);
    if (raw === null || raw === undefined) return { value: null, error: "empty response" };
    if (typeof raw === "object") {
      const o = raw as Record<string, unknown>;
      const inner = o.value ?? o.result ?? null;
      if (inner === null) {
        return { value: null, error: `unexpected object: ${JSON.stringify(raw).slice(0, 80)}` };
      }
      return { value: String(inner) };
    }
    return { value: String(raw) };
  } catch (e) {
    return { value: null, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const address = params.get("address");
  const fresh = params.get("fresh") === "1";
  const key = address ?? "anon";

  // `fresh=1` bypasses the cache â€” used right after a write so balances
  // reflect the new on-chain state instead of a stale snapshot.
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) {
    return Response.json(hit.body);
  }

  const client = getServerClient();

  const [p1a, p1b, p2a, p2b, intent] = await Promise.all([
    readOne(client, CONTRACTS.pool1, "get_reserve_a"),
    readOne(client, CONTRACTS.pool1, "get_reserve_b"),
    readOne(client, CONTRACTS.pool2, "get_reserve_a"),
    readOne(client, CONTRACTS.pool2, "get_reserve_b"),
    readOne(client, CONTRACTS.aggregator, "get_last_intent"),
  ]);

  let balGen: ReadResult = { value: "0" };
  let balUsdc: ReadResult = { value: "0" };
  let claims: ReadResult = { value: null };

  if (address) {
    // NOTE: address args must be CalldataAddress, not a hex string.
    const who = addr(address);
    [balGen, balUsdc, claims] = await Promise.all([
      readOne(client, CONTRACTS.tGEN, "balance_of", [who]),
      readOne(client, CONTRACTS.tUSDC, "balance_of", [who]),
      readOne(client, CONTRACTS.faucet, "claims_left", [who]),
    ]);
  }

  const errors = [
    ["pool1.reserve_a", p1a.error], ["pool1.reserve_b", p1b.error],
    ["pool2.reserve_a", p2a.error], ["pool2.reserve_b", p2b.error],
    ["tGEN.balance_of", balGen.error], ["tUSDC.balance_of", balUsdc.error],
    ["faucet.claims_left", claims.error],
  ].filter(([, e]) => !!e).map(([k, e]) => `${k}: ${e}`);

  const body = {
    pools: {
      pool1: { a: p1a.value ?? "0", b: p1b.value ?? "0" },
      pool2: { a: p2a.value ?? "0", b: p2b.value ?? "0" },
    },
    balances: { tGEN: balGen.value ?? "0", tUSDC: balUsdc.value ?? "0" },
    claimsLeft: claims.value,
    lastIntent: intent.value,
    errors,
  };

  // Only cache clean results, so a transient failure isn't pinned for 8s.
  if (errors.length === 0) cache.set(key, { at: Date.now(), body });

  return Response.json(body);
}

