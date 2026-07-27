// Contract addresses — studionet deployment (verified working)
// This file is the SINGLE SOURCE OF TRUTH for all addresses used in the frontend.
// If you redeploy, update ONLY this file.

export const CONTRACTS = {
  tGEN:       "0xd978F743Ce2Bad27c00A329F44f8F16b401F556C" as `0x${string}`,
  tUSDC:      "0xa04E4F945d941eD491C194E2BD29A4da06c37f07" as `0x${string}`,
  tETH:       "0x9f9baDCa68Dd4baD106C33E026db4f203bDdaF9d" as `0x${string}`,
  faucet:     "0x06C8C7580F33D84E31c664af6e7e74eca909c39f" as `0x${string}`,
  pool1:      "0x6A732A632972fC3cF8a76b3CfeE3356C549c761C" as `0x${string}`,
  pool2:      "0x5d7cf8621d1F88061895b0A44eC8E68941515cBf" as `0x${string}`,
  registry:   "0xf957AF53ff2C921aD6cAD76c4E9C5196866714B0" as `0x${string}`,
  aggregator: "0x9D5D33AF40781B6A41E3865df7B9bEF36adc6005" as `0x${string}`, // routing + AI intent
} as const;

export const TOKENS = [
  { symbol: "tGEN",  name: "Test GEN",  address: CONTRACTS.tGEN,  decimals: 18 },
  { symbol: "tUSDC", name: "Test USDC", address: CONTRACTS.tUSDC, decimals: 18 },
  { symbol: "tETH",  name: "Test ETH",  address: CONTRACTS.tETH,  decimals: 18 },
] as const;

export const PAIRS = [
  { label: "tGEN/tUSDC", tokenIn: "tGEN", tokenOut: "tUSDC" },
] as const;
