# GenLayer DEX Aggregator

An AI-native DEX aggregator built as Intelligent Contracts on GenLayer. You can
describe a swap in plain English, the contract parses that sentence on-chain
with an LLM, a validator committee agrees the parse was faithful, and a
routing contract picks the pool that pays out the most.

I built this because a DEX aggregator is one of the few DeFi primitives where
GenLayer's design actually changes what is possible. Routing itself is just
arithmetic — any chain can do it. What no other chain can do is take
"swap 50 tGEN for USDC", interpret it inside a contract, and have a committee
of independent validators agree the interpretation was correct before it is
accepted. That is the part I wanted to build.

---

## Live deployment

Everything below is deployed and working on **GenLayer studionet (chain ID 61999)**.

| Contract | Address |
| --- | --- |
| DexAggregator (routing + intent) | `0x9D5D33AF40781B6A41E3865df7B9bEF36adc6005` |
| PoolRegistry | `0xf957AF53ff2C921aD6cAD76c4E9C5196866714B0` |
| Pool #1 (tGEN/tUSDC) | `0x6A732A632972fC3cF8a76b3CfeE3356C549c761C` |
| Pool #2 (tGEN/tUSDC) | `0x5d7cf8621d1F88061895b0A44eC8E68941515cBf` |
| Faucet | `0x06C8C7580F33D84E31c664af6e7e74eca909c39f` |
| tGEN (test token) | `0xd978F743Ce2Bad27c00A329F44f8F16b401F556C` |
| tUSDC (test token) | `0xa04E4F945d941eD491C194E2BD29A4da06c37f07` |
| tETH (test token) | `0x9f9baDCa68Dd4baD106C33E026db4f203bDdaF9d` |

Both pools hold the same pair at different reserve ratios. That is deliberate —
with two pools quoting different prices, the aggregator has a real decision to
make on every trade.

---

## What actually happens when you swap

1. **You type a sentence.** "swap 50 tGEN for USDC" goes to
   `DexAggregator.parse_swap_intent()`.
2. **An LLM extracts the intent on-chain.** The leader validator runs the
   extraction and proposes `{"token_in": "tGEN", "token_out": "tUSDC", "amount": "50"}`.
3. **The committee judges it.** Every other validator independently checks the
   result against criteria I wrote into the contract — is this valid JSON, are
   the symbols real, does the amount match what was asked. They agree on
   *meaning*, not on identical text, which is the only way an LLM output can be
   settled on-chain. The accepted parse is stored in `last_intent`.
4. **The aggregator picks the route.** `best_pool()` and `best_quote()` read the
   registry, ask every registered pool for a quote on that exact amount, and
   return the winner.
5. **You swap against that pool.** Tokens go to the pool, `swap_a_for_b()`
   executes at the constant-product price, and the output lands in your wallet.

Step 4 is genuinely on-chain. The interface does not compute routes locally —
every number you see in the route panel is a return value from a contract call.

---

## Routing, with real numbers

Each pool prices a swap with the constant-product formula, charging 30 basis
points (0.30%) on the input:

```
in_after_fee = amount_in * (10000 - 30) / 10000
amount_out   = (in_after_fee * reserve_out) / (reserve_in + in_after_fee)
```

The aggregator asks each pool for its quote and returns the largest.

Here is a real sequence from the deployed contracts, which shows the routing is
live rather than hardcoded:

- I first swapped **100 tGEN** when Pool #1 held 1000/1000. It paid out
  **90.661089 tUSDC** and its reserves shifted to 1100 / 909.34.
- On the next trade the aggregator still preferred Pool #1 (75.5698 tUSDC vs
  Pool #2's ~72.5), so I routed there — pushing Pool #1 further out of balance.
- By the time I asked for a **50 tGEN** quote, Pool #1 could only offer
  **33.25 tUSDC** while Pool #2 offered **37.9863**. The aggregator switched to
  Pool #2 on its own.
- After that trade moved Pool #2's reserves too, the same 50 tGEN quote came
  back as **34.5377 tUSDC** — which is exactly
  `50 × 0.997 × 762.01 / (1050 + 49.85)`.

Nothing about which pool wins is fixed in code. It follows the reserves.

---

## The natural-language layer

This is the part that only works because of GenLayer.

`parse_swap_intent()` passes the user's sentence into
`gl.eq_principle.prompt_non_comparative()`. The leader performs the extraction
with an LLM; every validator then judges whether the output honours the criteria
I specified, rather than re-running the extraction and demanding identical text.

Two real results from the deployed contract:

| Input | Result stored on-chain |
| --- | --- |
| `swap 50 tGEN for USDC` | `{"token_in": "tGEN", "token_out": "tUSDC", "amount": "50"}` |
| `what is the weather in Lagos` | `{"error": "not a swap request"}` |

The rejection matters as much as the success — the criteria are strict enough
that a non-swap sentence cannot produce a fake route.

What I find most interesting is visible in the transaction receipts: the leader
ran `openai/gpt-5.4` while the validators ran `policy:prd-gemini`,
`policy:prd-kimi` and `policy:prd-gpt-5-4`. Different model families, from
different providers, independently agreeing that one output satisfied the
stated criteria. That is Optimistic Democracy doing something a single oracle
cannot.

---

## Architecture

Five Intelligent Contracts, written in Python.

### `DexAggregator` — the routing brain

Reads the registry, quotes every pool for a pair, returns the best. Also holds
the natural-language layer.

| Method | Type | What it does |
| --- | --- | --- |
| `best_pool(pair, amount_in)` | view | Address of the pool paying the most |
| `best_quote(pair, amount_in)` | view | That pool's output amount |
| `find_best_pool(pair, amount_in)` | write | Same as `best_pool`, as a transaction |
| `find_best_quote(pair, amount_in)` | write | Same as `best_quote`, as a transaction |
| `parse_swap_intent(request)` | write | LLM intent extraction under the equivalence principle |
| `get_last_intent()` | view | The most recently accepted parse |

This contract never holds or moves tokens. It decides where a swap should go;
you execute against the pool it names.

### `PoolRegistry` — discovery

| Method | Type | What it does |
| --- | --- | --- |
| `register_pool(pair, pool)` | write | Lists a pool under a pair label |
| `pool_count()` | view | Number of registered entries |
| `get_pool(index)` | view | Pool address at an index |
| `get_pair(index)` | view | Pair label at an index |

Registration is permissionless and idempotent — registering the same pool twice
does nothing. This is how the aggregator scales: any new pool that registers is
picked up on the next quote with no change to the aggregator.

### `Pool` — a constant-product AMM

| Method | Type | What it does |
| --- | --- | --- |
| `get_reserve_a()` / `get_reserve_b()` | view | Current reserves |
| `get_token_a()` / `get_token_b()` | view | The pair's token addresses |
| `quote_a_for_b(amount_in)` | view | Output for a token_a → token_b swap |
| `quote_b_for_a(amount_in)` | view | Output for a token_b → token_a swap |
| `sync_liquidity()` | write | Books the pool's current balances as reserves |
| `swap_a_for_b(amount_in, min_out, to)` | write | Executes a swap, enforcing `min_out` |
| `swap_b_for_a(amount_in, min_out, to)` | write | The reverse direction |

Swaps use a **push model**: you transfer the input token to the pool address
first, then call the swap method, which verifies it received the tokens before
paying out. There is no approve/allowance step.

The 0.30% fee is taken from the input and stays in the pool, growing the
reserves. There are no LP tokens, no fee distribution and no refunds — the fee
simply remains as liquidity.

### `Faucet` — test tokens

| Method | Type | What it does |
| --- | --- | --- |
| `register_token(symbol, address)` | write | Owner registers a token by symbol |
| `claim(symbol)` | write | Mints a fixed amount to the caller |
| `claims_left(user)` | view | Claims remaining for an address |
| `token_address(symbol)` | view | Registered address for a symbol |

Deployed with **1000 tokens per claim** and a cap of **5 claims per address**.
That cap is a lifetime total *across all tokens*, not per token — the counter is
keyed by address alone, so five claims of tGEN exhausts your tUSDC claims too.
The faucet mints by calling each token's `mint()`, so it must be set as that
token's minter first.

### `TestToken` — a minimal mintable token

`balance_of`, `get_total_supply`, `get_minter`, `set_minter` (owner only),
`mint` (minter only), `transfer`. No fee, no burn, no refund logic.

---

## The interface

A Next.js app with RainbowKit for wallet connection and genlayer-js for every
contract call.

The architecture is shaped by one constraint I hit early: `readContract` is
unreliable in the browser against hosted studionet, but works perfectly in
Node. So **all reads run server-side** through two API routes:

- `/api/state` — pool reserves, token balances, faucet claims, last intent
- `/api/quote` — calls the aggregator's `best_pool` / `best_quote` plus each
  pool's `quote_a_for_b`

Writes stay in the browser, because only the browser can prompt your wallet, and
are routed through `/api/rpc`, a thin same-origin proxy that forwards JSON-RPC
to studionet server-side to avoid CORS.

The result is that every routed figure in the UI is a contract return value.

---

## Running it

Deploy the contracts in order — the aggregator needs the registry's address:

```bash
genlayer network set studionet

genlayer deploy --contract ./contracts/token.py --args "TestGEN" "tGEN"
genlayer deploy --contract ./contracts/token.py --args "TestUSDC" "tUSDC"
genlayer deploy --contract ./contracts/token.py --args "TestETH" "tETH"
genlayer deploy --contract ./contracts/faucet.py --args 1000000000000000000000 5
genlayer deploy --contract ./contracts/pool.py --args <tGEN> <tUSDC> 30
genlayer deploy --contract ./contracts/pool.py --args <tGEN> <tUSDC> 30
genlayer deploy --contract ./contracts/registry.py
genlayer deploy --contract ./contracts/aggregator.py --args <registry>
```

Wire them up — make the faucet each token's minter, register the tokens, seed
both pools at different ratios, and register the pools:

```bash
genlayer write <token> set_minter --args <faucet>
genlayer write <faucet> register_token --args tGEN <tGEN>

# seed a pool: transfer both tokens in, then book the reserves
genlayer write <tGEN> transfer --args <pool> 1000000000000000000000
genlayer write <tUSDC> transfer --args <pool> 800000000000000000000
genlayer write <pool> sync_liquidity

genlayer write <registry> register_pool --args tGEN/tUSDC <pool>
```

Then run the interface:

```bash
cd web
npm install
npm run dev
```

Contract addresses live in `web/src/config/contracts.ts` — that file is the
single place to update after a redeploy.

---

## Engineering notes

Three things cost me real time, and none of them are obvious from the docs.

**Storage collections are pre-allocated.** GenVM sets up every `TreeMap` and
`DynArray` field *before* `__init__` runs. Constructing one yourself — even with
the fully-parametrised form — collides with the slot that already exists. With a
single collection you get away with it; with two you get
`AssertionError: Is right the same storage type?`, and `DynArray()` fails
outright with `this class can't be instantiated by user`. The fix is to assign
only scalars in `__init__` and leave collections alone. They start empty.

**Address arguments are not strings.** Passing `"0x4184..."` to a method that
takes an `Address` fails with `Missing or invalid parameters / execution failed`.
The VM expects a `CalldataAddress` built from 20 raw bytes. Methods taking no
arguments worked fine while every address-taking call failed, which is what gave
the bug away.

**The browser is not the CLI.** Reads that work perfectly from `genlayer call`
fail from a browser against hosted studionet. Moving reads to server-side API
routes — the same Node environment the CLI runs in — solved it completely.

Studionet also rate-limits at 500 requests/hour, so both read routes cache
briefly.

---

## Known limitations

I would rather state these plainly than have them discovered.

- The interface routes **tGEN → tUSDC only**. The contracts support both swap
  directions and any registered pair, but the UI has one pair wired up.
- **tETH is deployed but not in a pool**, so it is claimable and transferable
  but not swappable.
- The faucet's five claims are **shared across all three tokens**, so a fresh
  address must budget them.
- `sync_liquidity()` and `register_pool()` are **permissionless by design** for
  this sandbox. A production deployment would gate them.
- Pools are seeded manually. There is no liquidity-provision flow, no LP tokens
  and no fee withdrawal.
- Deployed on **studionet**, whose history can be reset.

---

## GenLayer features used

- **Intelligent Contracts** — all five contracts, written in Python
- **LLM execution** — `gl.eq_principle.prompt_non_comparative` drives on-chain
  intent extraction
- **Equivalence Principle (non-comparative)** — validators agree on meaning
  rather than byte-identical output
- **Optimistic Democracy** — a committee settles a non-deterministic result;
  receipts show different model families agreeing
- **Inter-contract calls** — `gl.get_contract_at(...).view()` and `.emit()` tie
  the aggregator, registry, pools and tokens together
- **Storage collections** — `TreeMap` and `DynArray` with `@allow_storage`
  dataclasses
- **GenLayer CLI** — deployment and verification
- **genlayer-js** — every read and write from the application

---

Built by Alpha — [@Asuzu_a](https://x.com/Asuzu_a) · [Afghanistan8](https://github.com/Afghanistan8)
