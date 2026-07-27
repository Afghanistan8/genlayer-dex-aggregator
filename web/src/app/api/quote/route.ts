export const runtime = "nodejs";
// Server-side quote route.
//
// This is where the route is actually chosen: it calls the DEPLOYED
// DexAggregator contract's best_pool()/best_quote() on-chain, and also asks
// each individual pool for its own quote so the UI can show the comparison.
//
// Nothing is computed in JavaScript â€” every number the interface displays for
// a route comes from an on-chain call. Reads run here (Node) because
// genlayer-js readContract is unreliable in the browser against studionet.

import { getServerClient } from "@/config/genlayer";
import { CONTRACTS } from "@/config/contracts";

export const dynamic = "force-dynamic";

const PAIR = "tGEN/tUSDC";
const CACHE_MS = 5000;
const cache = new Map<string, { at: number; body: unknown }>();

type R = { value: string | null; error?: string };

async function readOne(
  client: ReturnType<typeof getServerClient>,
  address: `0x${string}`,
  functionName: string,
  args: unknown[]
): Promise<R> {
  try {
    const raw = await client.readContract({ address, functionName, args } as never);
    if (raw === null || raw === undefined) return { value: null, error: "empty response" };
    if (typeof raw === "object") {
      const o = raw as Record<string, unknown>;
      const inner = o.value ?? o.result ?? null;
      return inner === null
        ? { value: null, error: `unexpected object: ${JSON.stringify(raw).slice(0, 80)}` }
        : { value: String(inner) };
    }
    return { value: String(raw) };
  } catch (e) {
    return { value: null, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
}

export async function GET(req: Request) {
  const amount = new URL(req.url).searchParams.get("amount") ?? "0";

  let amt: bigint;
  try { amt = BigInt(amount); } catch { amt = 0n; }
  if (amt <= 0n) {
    return Response.json({ bestPool: null, bestOut: "0", pools: [], errors: [] });
  }

  const hit = cache.get(amount);
  if (hit && Date.now() - hit.at < CACHE_MS) return Response.json(hit.body);

  const client = getServerClient();

  // best_pool / best_quote come from the aggregator contract itself.
  // The per-pool numbers come from each pool's own quote_a_for_b.
  const [bestPool, bestOut, q1, q2] = await Promise.all([
    readOne(client, CONTRACTS.aggregator, "best_pool", [PAIR, amt]),
    readOne(client, CONTRACTS.aggregator, "best_quote", [PAIR, amt]),
    readOne(client, CONTRACTS.pool1, "quote_a_for_b", [amt]),
    readOne(client, CONTRACTS.pool2, "quote_a_for_b", [amt]),
  ]);

  const errors = [
    ["aggregator.best_pool", bestPool.error],
    ["aggregator.best_quote", bestOut.error],
    ["pool1.quote_a_for_b", q1.error],
    ["pool2.quote_a_for_b", q2.error],
  ].filter(([, e]) => !!e).map(([k, e]) => `${k}: ${e}`);

  const body = {
    bestPool: bestPool.value,          // address chosen by the contract
    bestOut: bestOut.value ?? "0",     // output quoted by the contract
    pools: [
      { key: "pool1", label: "Pool #1", address: CONTRACTS.pool1, out: q1.value ?? "0" },
      { key: "pool2", label: "Pool #2", address: CONTRACTS.pool2, out: q2.value ?? "0" },
    ],
    errors,
  };

  if (errors.length === 0) cache.set(amount, { at: Date.now(), body });
  return Response.json(body);
}

