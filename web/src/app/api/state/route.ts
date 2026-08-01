export const runtime = "nodejs";
// Server-side state reader for the single GenLayerDEX contract.
// genlayer-js readContract works in Node (like the CLI) but not in the browser
// against hosted studionet, so all reads happen here and return plain JSON.
// Address args must be CalldataAddress, not hex strings.

import { getServerClient, addr } from "@/config/genlayer";
import { DEX } from "@/config/contracts";

export const dynamic = "force-dynamic";

type R = { value: string | null; error?: string };

const CACHE_MS = 8000;
const cache = new Map<string, { at: number; body: unknown }>();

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
      return inner === null
        ? { value: null, error: `object: ${JSON.stringify(raw).slice(0, 80)}` }
        : { value: String(inner) };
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

  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return Response.json(hit.body);

  const client = getServerClient();

  // pool reserves (no address arg)
  const [p1g, p1u, p2g, p2u] = await Promise.all([
    read(client, "get_reserve", [1, "tGEN"]),
    read(client, "get_reserve", [1, "tUSDC"]),
    read(client, "get_reserve", [2, "tGEN"]),
    read(client, "get_reserve", [2, "tUSDC"]),
  ]);

  let balGen: R = { value: "0" };
  let balUsdc: R = { value: "0" };
  let balEth: R = { value: "0" };
  let claims: R = { value: null };

  if (address) {
    const who = addr(address); // CalldataAddress, not a hex string
    [balGen, balUsdc, balEth, claims] = await Promise.all([
      read(client, "balance_of", ["tGEN", who]),
      read(client, "balance_of", ["tUSDC", who]),
      read(client, "balance_of", ["tETH", who]),
      read(client, "claims_left", [who]),
    ]);
  }

  const errors = [
    ["p1.gen", p1g.error], ["p1.usdc", p1u.error],
    ["p2.gen", p2g.error], ["p2.usdc", p2u.error],
    ["bal.tGEN", balGen.error], ["bal.tUSDC", balUsdc.error],
    ["bal.tETH", balEth.error], ["claims_left", claims.error],
  ].filter(([, e]) => !!e).map(([k, e]) => `${k}: ${e}`);

  const body = {
    reserves: {
      pool1: { gen: p1g.value ?? "0", usdc: p1u.value ?? "0" },
      pool2: { gen: p2g.value ?? "0", usdc: p2u.value ?? "0" },
    },
    balances: {
      tGEN: balGen.value ?? "0",
      tUSDC: balUsdc.value ?? "0",
      tETH: balEth.value ?? "0",
    },
    claimsLeft: claims.value,
    errors,
  };

  if (errors.length === 0) cache.set(key, { at: Date.now(), body });
  return Response.json(body);
}
