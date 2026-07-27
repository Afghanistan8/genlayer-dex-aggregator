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

/**
 * genlayer-js signs via the GLOBAL window.ethereum, not via wagmi's connector.
 * With several wallet extensions installed, the extension that owns
 * window.ethereum may differ from the one RainbowKit connected — and wallet
 * authorization is per-origin, so on a fresh domain it rejects signing with
 * error 4100 ("account has not been authorized"). This asks THAT provider for
 * access and confirms it holds the address we are about to sign with.
 */
export async function ensureWalletAuthorized(address: string): Promise<void> {
  const eth = (window as unknown as { ethereum?: { request: (a: { method: string }) => Promise<unknown> } }).ethereum;
  if (!eth) throw new Error("No wallet found in this browser.");
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  const ok = accounts?.some((a) => a.toLowerCase() === address.toLowerCase());
  if (!ok) {
    throw new Error(
      `Your default wallet extension is not connected as ${address.slice(0, 6)}…${address.slice(-4)}. ` +
      "Open the wallet that owns this address and connect it to this site."
    );
  }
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
