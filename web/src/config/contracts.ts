// Single self-contained DEX contract on studionet (verified).
// This one contract holds the token ledger, the pools, the faucet, routing,
// and the AI intent parser — so the frontend only needs one address.

export const DEX = "0xda4Ef8BD0735c46D04d2755543ab3C6A7061F74B" as `0x${string}`;

export const TOKENS = [
  { symbol: "tGEN",  name: "Test GEN" },
  { symbol: "tUSDC", name: "Test USDC" },
  { symbol: "tETH",  name: "Test ETH" },
] as const;
