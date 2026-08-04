# Tests

Direct-mode tests for `contracts/dex.py` — in-memory, no Docker, no network,
no live model.

```bash
pip install genlayer-test
pytest tests/ -v
```

All 21 tests pass deterministically.

## Why these tests exist

Portal review rejected the natural-language path because the parse wasn't a
verifiable non-deterministic LLM call. `swap_with_intent` now makes an explicit
`gl.nondet.exec_prompt(prompt, response_format="json")` call, judged by every
validator through `gl.eq_principle.prompt_non_comparative` before it is
accepted. These tests cover the three required categories:

- **Valid** — plain swaps, the reverse direction, synonym mapping (GEN→tGEN),
  decimal amounts. Must succeed and change balances by exactly the parsed
  amount.
- **Malformed** — an empty request, a non-JSON model reply, a bare number, JSON
  with the wrong shape. Must revert before any state change.
- **Ambiguous** — missing amount, missing token, a zero amount, matching
  token_in/token_out. Must revert cleanly.

Every malformed/ambiguous case snapshots balances **and pool reserves** before
and after, and asserts they are identical — proving the parse is checked before
settlement, not after. `test_intent_parse_and_swap_is_one_atomic_transaction`
proves a successful parse debits/credits exactly once, with reserves conserved.

The typed `swap()` path and the faucet are covered separately: atomicity,
sender binding, the slippage revert, routing to the better-priced pool, and the
shared per-address claim cap.

## How the nondeterminism is made deterministic

Two layers are non-deterministic on-chain and are mocked so the suite is
reproducible (both live in `conftest.py`, nowhere in the tests themselves):

1. **The LLM.** `direct_vm.mock_llm(pattern, response)` supplies the exact
   `exec_prompt` output per test — a structured intent for valid cases, an
   `{"error": …}` object or non-JSON text for the rejection cases.
2. **The equivalence-principle consensus.** `prompt_non_comparative` runs an
   NLP leader/validator round on-chain; in Direct Mode there is no validator
   set, so a small gl-call hook resolves the principle to the leader's own
   structured output ("the network agreed with the parse"). This is the
   consensus analogue of `mock_llm`.

`conftest.py` also pins the GenVM runner to a release that ships the universal
tarball (override with `GLTEST_SDK_VERSION`) and keeps it on `sys.path` for
every test, so address arguments decode to real `Address` objects. None of this
changes contract behaviour — it only removes the two sources of nondeterminism
so `valid`, `malformed`, and `ambiguous` are exact, repeatable outcomes.
