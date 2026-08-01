// Single self-contained DEX contract on studionet (verified).
// This one contract holds the token ledger, the pools, the faucet, routing,
// and the AI intent parser — so the frontend only needs one address.

export const DEX = "0xDdC1844E9D7d3B2385ebebA44D2AB937EDe6CD3a" as `0x${string}`;

export const TOKENS = [
  { symbol: "tGEN",  name: "Test GEN" },
  { symbol: "tUSDC", name: "Test USDC" },
  { symbol: "tETH",  name: "Test ETH" },
] as const;
