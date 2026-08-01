export const runtime = "nodejs";
// Server-side quote route. The route is chosen BY the deployed contract:
// best_pool()/best_quote() plus each pool's pool_quote(). No JS routing math.

import { getServerClient } from "@/config/genlayer";
import { DEX } from "@/config/contracts";

export const dynamic = "force-dynamic";

const CACHE_MS = 5000;
const cache = new Map<string, { at: number; body: unknown }>();

type R = { value: string | null; error?: string };

async function read(
  client: ReturnType<typeof getServerClient>,
  functionName: string,
  args: unknown[]
): Promise<R> {
  try {
    const raw = await client.readContract({ address: DEX, functionName, args } as never);
    if (raw === null || raw === undefined) return { value: null, error: "empty" };
    if (typeof raw === "object") {
      const o = raw as Record<string, unknown>;
      const inner = o.value ?? o.result ?? null;
      return inner === null ? { value: null, error: "object" } : { value: String(inner) };
    }
    return { value: String(raw) };
  } catch (e) {
    return { value: null, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const amount = params.get("amount") ?? "0";
  const tokenIn = params.get("tokenIn") ?? "tGEN";

  let amt: bigint;
  try { amt = BigInt(amount); } catch { amt = 0n; }
  if (amt <= 0n) {
    return Response.json({ bestPool: "0", bestOut: "0", pools: [], errors: [] });
  }

  const cacheKey = `${tokenIn}:${amount}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return Response.json(hit.body);

  const client = getServerClient();
  const [bestPool, bestOut, q1, q2] = await Promise.all([
    read(client, "best_pool",  [tokenIn, amt]),
    read(client, "best_quote", [tokenIn, amt]),
    read(client, "pool_quote", [1, tokenIn, amt]),
    read(client, "pool_quote", [2, tokenIn, amt]),
  ]);

  const errors = [
    ["best_pool", bestPool.error], ["best_quote", bestOut.error],
    ["pool1.quote", q1.error], ["pool2.quote", q2.error],
  ].filter(([, e]) => !!e).map(([k, e]) => `${k}: ${e}`);

  const body = {
    bestPool: bestPool.value ?? "0",   // "1" or "2"
    bestOut: bestOut.value ?? "0",
    pools: [
      { key: "pool1", label: "Pool #1", index: "1", out: q1.value ?? "0" },
      { key: "pool2", label: "Pool #2", index: "2", out: q2.value ?? "0" },
    ],
    errors,
  };

  if (errors.length === 0) cache.set(cacheKey, { at: Date.now(), body });
  return Response.json(body);
}
