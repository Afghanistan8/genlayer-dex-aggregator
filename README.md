# GenLayer DEX Aggregator

**Portal review rejected an earlier version of this contract with:**
> "The natural-language swap currently passes the user's raw sentence toward
> JSON parsing without any LLM call that produces the required structured
> intent. Implement that nondeterministic parse in the contract and add tests
> for valid, malformed, and ambiguous instructions before settlement."

**Portal review rejected an earlier version of this contract with:**
> "Thanks for the submission. The natural-language swap currently passes the
> user's raw sentence toward JSON parsing without any LLM call that produces the
> required structured intent. Implement that nondeterministic parse in the
> contract and add tests for valid, malformed, and ambiguous instructions before
> settlement."

That's fixed. `swap_with_intent` now makes an explicit, unmistakable generative
call — `gl.nondet.exec_prompt(prompt, response_format="json")` — that asks a
model to produce the structured JSON intent. That call is wrapped in
`gl.eq_principle.prompt_non_comparative`, so every validator independently
judges whether the generated intent satisfies criteria I wrote into the
contract, before it is ever accepted. A malformed or ambiguous instruction is
required to fail as an explicit error, and the contract raises on it *before*
touching any balance or pool reserve — settlement only happens after
consensus on a valid, well-formed intent.

`tests/test_dex.py` proves this with 21 Direct-mode tests across the three
categories the review named:

- **Valid** — plain swaps, the reverse direction, synonym mapping (GEN→tGEN),
  decimal amounts. Each must succeed and move balances by exactly the parsed
  amount.
- **Malformed** — an empty request, a non-JSON model reply, a bare number, and
  correctly-shaped-but-wrong JSON. Each must revert before any state change.
- **Ambiguous** — missing amount, missing token, a zero amount, matching
  token_in/token_out. Each must revert cleanly.

Every failing case asserts balances **and pool reserves** are byte-identical
before and after, proving nothing settles on a bad parse. The LLM and the
equivalence-principle consensus are mocked so the run is deterministic; see
`tests/README.md` for how to run them.

I also built the first version as several contracts — separate tokens, pools,
a registry and an aggregator. A security review correctly found that design let
any contract register as a "pool" and receive a user's tokens, and that
splitting a swap into a transfer step and a swap step left no binding between
who deposited and who swapped, with no recovery if the second step failed.
This version is a ground-up redesign that fixes all of that by keeping
everything inside one contract.

---

## Live deployment

Deployed and working on **GenLayer studionet (chain ID 61999)**.

| | |
| --- | --- |
| Contract | `GenLayerDEX` |
| Address | `0xDdC1844E9D7d3B2385ebebA44D2AB937EDe6CD3a` |
| Live app | https://genlayer-dex-aggregator.vercel.app |

One contract holds the token ledger, the pools, the faucet, the router and the
natural-language parser. There is nothing else to trust.

---

## The security model (why this is one contract)

On GenLayer, a contract that writes to another contract does so by emitting an
asynchronous message — the write is not a synchronous call whose result the
caller can inspect and react to in the same execution. That means a router
spread across several contracts cannot guarantee that "take the user's tokens,
route, check slippage, pay out" all happen as one indivisible step. The gap
between those steps is exactly where the original design was unsafe.

So I moved everything into a single contract with an internal ledger. A swap is
now one synchronous method, and every concern the review raised is handled
inside it:

- **No fake pools.** Pools are internal state (`p1_gen/p1_usdc`,
  `p2_gen/p2_usdc`), not external contracts. Their identity and reserves are
  intrinsic and cannot be spoofed or injected by anything on the outside.
- **Sender binding.** Every swap spends only `gl.message.sender_address`'s own
  internal balance. No one can act on tokens another account holds.
- **Atomic execution with recovery.** Routing, the slippage check and
  settlement all run in `_do_swap`. If anything fails — including an unmet
  `min_out` — the method raises and the whole transaction reverts with no state
  change. Nothing can be left stranded, because there is no deposit-then-swap
  gap to strand it in.
- **Slippage protection.** The caller passes `min_out`; if the routed output is
  below it, the swap reverts before any balances move.
- **Caller-bound intents.** `swap_with_intent` parses the sentence AND executes
  the swap in the same transaction, bound to the caller. A parsed intent can
  never be replayed by, or applied to, anyone else.

I verified the recovery property directly: I sent a swap with an impossible
`min_out`. The transaction was accepted by consensus, but the swap reverted and
my balance was unchanged — the atomic rollback the review asked for, proven
on-chain.

---

## What happens when you swap

Two entry points, both atomic and both bound to the caller:

**Typed swap** — `swap(token_in, token_out, amount_in, min_out)`. The interface
reads the best quote from the contract, sets `min_out` to that quote minus 1%,
and sends one transaction. Routing, slippage and settlement happen inside it.

**Natural-language swap** — `swap_with_intent(request, max_slippage_bps)`:

1. Your sentence ("swap 20 tGEN for USDC") goes to the contract.
2. The leader validator runs an LLM —
   `gl.nondet.exec_prompt(prompt, response_format="json")` — to extract
   `{"token_in": "tGEN", "token_out": "tUSDC", "amount": "20"}`, all inside
   `gl.eq_principle.prompt_non_comparative`.
3. Every other validator independently judges the result against criteria I
   wrote into the contract — valid JSON, real symbols, an amount that matches
   the request. They agree on *meaning*, not identical text.
4. Only after that consensus does the contract, in the same transaction, derive
   `min_out` from your slippage tolerance, route to the best pool, and settle —
   or revert if the sentence wasn't a swap or slippage isn't met.

---

## Routing, with real numbers

Each pool prices a swap with the constant-product formula, taking a 0.30% fee
from the input:

```
in_after_fee = amount_in * (10000 - 30) / 10000
amount_out   = (in_after_fee * reserve_out) / (reserve_in + in_after_fee)
```

`best_quote()` and `best_pool()` ask every pool for its output on that exact
amount and return the winner. The interface displays those contract return
values directly — it does not compute routes itself.

Pool #1 is seeded 1000/1000 and Pool #2 is seeded 1000/800, so they quote
different prices for the same trade. A worked example from the deployed
contract: swapping **100 tGEN** into a fresh Pool #1 returns
**90.661089 tUSDC** — exactly `100 × 0.997 × 1000 / (1000 + 99.7)`. As swaps
shift reserves, the winning pool changes on its own; after enough tGEN had gone
into Pool #1, a later swap routed through Pool #2 instead. Nothing about which
pool wins is hardcoded — it follows the reserves.

---

## The natural-language layer

This is the part that only works because of GenLayer. What I find most telling
is visible in the transaction receipts: the leader ran `openai/gpt-5.4` while
the validators ran `policy:prd-gemini`, `policy:prd-kimi` and
`policy:prd-gpt-5-4`. Different model families, from different providers,
independently agreeing that one output satisfied the stated criteria — and only
then is the swap it drives allowed to settle. A non-swap sentence produces an
`error` from the parser, and the transaction reverts.

---

## Contract API

`GenLayerDEX` — one contract, written in Python.

| Method | Type | What it does |
| --- | --- | --- |
| `swap(token_in, token_out, amount_in, min_out)` | write | Atomic, sender-bound swap; reverts if `min_out` unmet |
| `swap_with_intent(request, max_slippage_bps)` | write | Parses the sentence and swaps in one caller-bound tx |
| `claim(symbol)` | write | Credits 1000 test tokens to the caller's ledger |
| `balance_of(symbol, who)` | view | Internal balance of a token for an address |
| `get_reserve(pool, symbol)` | view | A pool's current reserve of a token |
| `pool_quote(pool, token_in, amount_in)` | view | One pool's output for a swap |
| `best_quote(token_in, amount_in)` | view | The best output across pools |
| `best_pool(token_in, amount_in)` | view | The pool that gives the best output |
| `claims_left(who)` | view | Faucet claims remaining for an address |

Swappable pair: tGEN/tUSDC, both directions. The 0.30% fee stays in the pool
reserve — there are no LP tokens, no fee distribution and no refunds. Pool
reserves are protocol-seeded demo liquidity.

---

## The interface

A Next.js app with RainbowKit for wallet connection and genlayer-js for every
contract call. It supports MetaMask, OKX, Phantom and Rabby, and signing is
routed through the specific wallet you pick.

One constraint shaped the architecture: genlayer-js `readContract` is reliable
in Node but not in the browser against hosted studionet. So **every read runs
server-side** through two API routes — `/api/state` (balances, pool reserves,
faucet claims) and `/api/quote` (the contract's `best_pool`/`best_quote` plus
each pool's `pool_quote`). Writes stay in the browser, since only the browser
can prompt your wallet, and their RPC is forwarded through `/api/rpc`, a
same-origin proxy that talks to studionet server-side to avoid CORS.

The result is that every routed number in the UI is a contract return value.

---

## Running it

Deploy the single contract (it self-seeds its pools and faucet on construction):

```bash
genlayer network set studionet
genlayer deploy --contract ./contracts/dex.py
```

Try it from the CLI:

```bash
# claim, then check your internal balance
genlayer write <DEX> claim --args tGEN
genlayer call  <DEX> balance_of --args tGEN <your-address>

# see the route the contract picks for 100 tGEN
genlayer call  <DEX> best_pool  --args tGEN 100000000000000000000
genlayer call  <DEX> best_quote --args tGEN 100000000000000000000

# atomic swap with a slippage floor
genlayer write <DEX> swap --args tGEN tUSDC 100000000000000000000 90000000000000000000

# natural-language swap (parse + execute in one tx), 1% max slippage
genlayer write <DEX> swap_with_intent --args "swap 20 tGEN for USDC" 100
```

Then run the interface:

```bash
cd web
npm install
npm run dev
```

Run the test suite (the one the portal review specifically asked for):

```bash
pip install genlayer-test
pytest tests/ -v
```

All 21 tests run in Direct Mode — no Docker, no network, no live model.
`tests/conftest.py` pins the GenVM runner and makes the LLM call and the
equivalence-principle consensus deterministic (the LLM via `mock_llm`, the
consensus via a small documented hook), so the valid / malformed / ambiguous
cases are reproducible on any machine. See `tests/README.md` for details.

The contract address lives in `web/src/config/contracts.ts` — the single place
to update after a redeploy.

---

## Engineering notes

Things that cost me real time and are not obvious from the docs:

**Cross-contract writes are asynchronous.** This is the finding that drove the
whole redesign. Because a contract-to-contract write is an emitted message, not
a synchronous call, you cannot compose "pull + swap + slippage check" atomically
across contracts. Keeping the swap inside one contract is what makes atomicity
guaranteed rather than hoped for.

**Storage collections are pre-allocated.** GenVM zero-initialises every
`TreeMap`/`DynArray` field before `__init__` runs. Constructing one yourself
collides with the slot that already exists. `__init__` assigns only scalars; the
four balance/claims maps start empty on their own.

**Address arguments are not strings.** Passing `"0x…"` to a method that takes an
`Address` fails with `Missing or invalid parameters`. The VM expects a
`CalldataAddress` built from 20 raw bytes.

**The browser is not the CLI.** Reads that work from `genlayer call` fail from a
browser against hosted studionet. Moving reads to server-side API routes — the
same Node environment the CLI uses — solved it.

Studionet also rate-limits at 500 requests/hour, so both read routes cache
briefly.

---

## Known limitations

Stated plainly rather than left to be discovered:

- The typed swap interface supports **both directions** (tGEN ⇄ tUSDC) via the
  flip control; the natural-language box accepts either direction in prose.
- **tETH is claimable but not in a pool**, so it is not swappable.
- The faucet allows **up to 100 claims per address, counted across all three
  tokens combined** (the claim counter is keyed by address, not by token).
- Pool reserves are **protocol-seeded demo liquidity**. There is no
  liquidity-provision flow, no LP tokens and no fee withdrawal.
- Deployed on **studionet**, whose history can be reset.

---

## GenLayer features used

- **Intelligent Contracts** — the whole DEX, written in Python
- **LLM execution** — `gl.eq_principle.prompt_non_comparative` drives on-chain
  intent extraction
- **Equivalence Principle (non-comparative)** — validators agree on meaning
  rather than byte-identical output
- **Optimistic Democracy** — a committee settles a non-deterministic result;
  receipts show different model families agreeing
- **Storage collections** — `TreeMap` for the internal token ledger and faucet
  accounting
- **GenLayer CLI** and **genlayer-js** — deployment, and every read and write
  from the application

---

Built by Alpha — [@Asuzu_a](https://x.com/Asuzu_a) - [Afghanistan8](https://github.com/Afghanistan8)
