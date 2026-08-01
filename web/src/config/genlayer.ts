// GenLayer client setup for the single GenLayerDEX contract on studionet.
// Reads run server-side (Node); writes run in the browser via the wallet the
// user picked, with RPC proxied through /api/rpc to avoid CORS.

import { createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { CalldataAddress } from "genlayer-js/types";

export type Eip1193Provider = {
  request: (args: { method: string; params?: unknown }) => Promise<unknown>;
};

/** Convert a 0x hex address into the CalldataAddress the VM expects. */
export function addr(hex: string): CalldataAddress {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(20);
  for (let i = 0; i < 20; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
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

/** Browser write client — the chosen wallet signs; RPC via our proxy. */
export function getWriteClient(address: string, provider?: Eip1193Provider) {
  return createClient({
    chain: studionet,
    account: address as `0x${string}`,
    endpoint: proxyEndpoint(),
    ...(provider ? { provider } : {}),
  } as never);
}

/**
 * genlayer-js signs via the wallet's provider. With several extensions
 * installed, confirm the chosen provider actually holds the address before
 * signing (per-origin authorization; error 4100 otherwise).
 */
export async function ensureWalletAuthorized(
  address: string,
  provider?: Eip1193Provider
): Promise<void> {
  const eth = provider ?? (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
  if (!eth) throw new Error("No wallet found in this browser.");
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  const ok = accounts?.some((a) => a.toLowerCase() === address.toLowerCase());
  if (!ok) {
    throw new Error(
      `The selected wallet is not connected as ${address.slice(0, 6)}…${address.slice(-4)}. ` +
      "Switch to that account in your wallet and try again."
    );
  }
}
