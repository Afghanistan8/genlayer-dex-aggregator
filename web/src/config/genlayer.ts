// GenLayer client setup for studionet.
//
// Two things here that are easy to get wrong:
//  1. Address ARGUMENTS must be passed as CalldataAddress (20 raw bytes), not
//     as hex strings. A plain string fails with "Missing or invalid parameters
//     / execution failed". This matches what the genlayer CLI sends.
//  2. Browser RPC is proxied through our own /api/rpc route to dodge CORS.

import { createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { CalldataAddress } from "genlayer-js/types";

/** Convert a 0x hex address into the calldata address type the VM expects. */
export function addr(hex: string): CalldataAddress {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(20);
  for (let i = 0; i < 20; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return new CalldataAddress(bytes);
}

function proxyEndpoint(): string {
  if (typeof window !== "undefined") return `${window.location.origin}/api/rpc`;
  return "/api/rpc";
}

/** Server-side read client — talks to studionet directly (no CORS in Node). */
export function getServerClient() {
  return createClient({ chain: studionet });
}

/** Browser write client — wallet signs, RPC goes through our proxy. */
export function getWriteClient(address: string) {
  return createClient({
    chain: studionet,
    account: address as `0x${string}`,
    endpoint: proxyEndpoint(),
  });
}
