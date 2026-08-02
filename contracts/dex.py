# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
GenLayerDEX — a single self-contained, atomic AMM aggregator.

WHY THIS IS ONE CONTRACT (this is the source of truth for the security model):

The previous version split tokens, pools, a registry and the aggregator into
separate contracts. That design had three real flaws (all correctly flagged in
review):
  1. the registry was permissionless, so ANY contract could register as a
     "pool", report an inflated quote, and receive a user's tokens;
  2. swaps were a two-step push (transfer tokens to a pool, THEN call swap),
     with no binding between the depositor and the swapper — a second caller
     could swap tokens a first user had just deposited;
  3. if the swap step failed after the transfer, the tokens were stranded with
     no recovery.

On GenLayer, cross-contract WRITES are emitted as asynchronous messages, so a
router spanning multiple contracts cannot guarantee that "pull tokens + swap +
slippage check" happen atomically. The only way to make execution provably
atomic is to keep it inside ONE contract. So this contract owns everything:

  • the token ledger (internal balances — this contract is the custodian)
  • the pools (internal reserves — their identity and reserves are intrinsic
    state and cannot be spoofed by any external contract)
  • routing, slippage protection and settlement, all in a SINGLE synchronous
    method bound to gl.message.sender_address

A swap therefore either completes in full or reverts with no state change
(raising reverts the whole transaction). There is no deposit/swap gap, no
sender ambiguity, and nothing can be left stranded.

Fees: 0.30% is taken from the input and stays in the pool reserve. There are no
LP tokens, no fee distribution and no refunds. Pool reserves are protocol-
seeded demo liquidity. Swappable pair: tGEN/tUSDC (both directions). tETH is
claimable but not in a pool.

STORAGE NOTE: GenVM zero-initialises every storage collection; they must NOT be
constructed in __init__ (only scalars are assigned there).
"""

from genlayer import *
import json


class GenLayerDEX(gl.Contract):
    owner: Address
    fee_bps: u256

    # --- internal token ledger: one balance map per supported symbol ---
    bal_gen: TreeMap[Address, u256]
    bal_usdc: TreeMap[Address, u256]
    bal_eth: TreeMap[Address, u256]

    # --- two internal AMM pools over tGEN/tUSDC at different ratios ---
    p1_gen: u256
    p1_usdc: u256
    p2_gen: u256
    p2_usdc: u256

    # --- faucet ---
    faucet_amount: u256
    max_claims: u256
    claims: TreeMap[Address, u256]

    def __init__(self):
        self.owner = gl.message.sender_address
        self.fee_bps = 30                       # 0.30%
        self.faucet_amount = 1000 * (10 ** 18)  # 1000 tokens per claim
        self.max_claims = 100                   # total claims per address, across ALL tokens
        # protocol-seeded demo liquidity, deliberately different ratios so the
        # aggregator has a real routing choice
        self.p1_gen = 1000 * (10 ** 18)
        self.p1_usdc = 1000 * (10 ** 18)        # pool 1 — 1 : 1.00
        self.p2_gen = 1000 * (10 ** 18)
        self.p2_usdc = 800 * (10 ** 18)         # pool 2 — 1 : 0.80
        # bal_*, claims are storage maps — pre-allocated empty, do NOT construct

    # ------------------------------------------------------------------ utils
    def _require(self, cond: bool, msg: str) -> None:
        if not cond:
            raise gl.vm.UserError(msg)

    def _is_token(self, s: str) -> bool:
        return s == "tGEN" or s == "tUSDC" or s == "tETH"

    def _get_bal(self, symbol: str, who: Address) -> u256:
        if symbol == "tGEN":
            return self.bal_gen.get(who, 0)
        if symbol == "tUSDC":
            return self.bal_usdc.get(who, 0)
        if symbol == "tETH":
            return self.bal_eth.get(who, 0)
        raise gl.vm.UserError("unknown token")

    def _add_bal(self, symbol: str, who: Address, amt: u256) -> None:
        if symbol == "tGEN":
            self.bal_gen[who] = self.bal_gen.get(who, 0) + amt
        elif symbol == "tUSDC":
            self.bal_usdc[who] = self.bal_usdc.get(who, 0) + amt
        elif symbol == "tETH":
            self.bal_eth[who] = self.bal_eth.get(who, 0) + amt
        else:
            raise gl.vm.UserError("unknown token")

    def _sub_bal(self, symbol: str, who: Address, amt: u256) -> None:
        cur = self._get_bal(symbol, who)
        self._require(cur >= amt, "insufficient balance")
        if symbol == "tGEN":
            self.bal_gen[who] = cur - amt
        elif symbol == "tUSDC":
            self.bal_usdc[who] = cur - amt
        elif symbol == "tETH":
            self.bal_eth[who] = cur - amt

    # constant-product output, fee applied to the input
    def _amount_out(self, amount_in: u256, reserve_in: u256, reserve_out: u256) -> u256:
        if amount_in == 0 or reserve_in == 0 or reserve_out == 0:
            return 0
        in_after_fee = amount_in * (10000 - self.fee_bps) // 10000
        return (in_after_fee * reserve_out) // (reserve_in + in_after_fee)

    # reserves of a pool in (token_in, token_out) orientation for tGEN/tUSDC
    def _reserves(self, pool: int, token_in: str):
        if pool == 1:
            gen, usdc = self.p1_gen, self.p1_usdc
        else:
            gen, usdc = self.p2_gen, self.p2_usdc
        if token_in == "tGEN":
            return gen, usdc          # in = gen, out = usdc
        return usdc, gen              # in = usdc, out = gen

    def _pool_quote(self, pool: int, token_in: str, amount_in: u256) -> u256:
        r_in, r_out = self._reserves(pool, token_in)
        return self._amount_out(amount_in, r_in, r_out)

    # pick the pool with the best output; validates each pool has real reserves
    def _best(self, token_in: str, amount_in: u256):
        best_pool = 0
        best_out = 0
        for pool in (1, 2):
            r_in, r_out = self._reserves(pool, token_in)
            if r_in == 0 or r_out == 0:
                continue                       # skip pools with no liquidity
            out = self._amount_out(amount_in, r_in, r_out)
            if out > best_out:
                best_out = out
                best_pool = pool
        return best_pool, best_out

    def _to_raw(self, s: str) -> u256:
        s = s.strip()
        if "." in s:
            whole, frac = s.split(".", 1)
        else:
            whole, frac = s, ""
        frac = (frac + ("0" * 18))[:18]
        return int(whole or "0") * (10 ** 18) + int(frac or "0")

    # ---------------------------------------------------- atomic swap (core)
    # Everything here happens in ONE synchronous method bound to `caller`:
    # validate -> quote best pool -> enforce slippage -> settle. Any failure
    # raises and reverts the whole transaction, so funds can never be stranded
    # and no other account can act on this caller's balance.
    def _do_swap(self, caller: Address, token_in: str, token_out: str,
                 amount_in: u256, min_out: u256) -> str:
        self._require(token_in != token_out, "token_in == token_out")
        self._require({token_in, token_out} == {"tGEN", "tUSDC"},
                      "only the tGEN/tUSDC pair is swappable")
        self._require(amount_in > 0, "amount_in must be > 0")

        # SENDER BINDING: spend only the caller's own balance
        self._require(self._get_bal(token_in, caller) >= amount_in,
                      "insufficient balance")

        # ROUTING + POOL VALIDATION: only internal pools with real reserves
        pool, out = self._best(token_in, amount_in)
        self._require(pool != 0 and out > 0, "no route with liquidity")

        # SLIPPAGE: revert atomically before any state change if unmet
        self._require(out >= min_out, "slippage: output below min_out")

        # SETTLE atomically: caller ledger + pool reserves move together
        self._sub_bal(token_in, caller, amount_in)
        self._add_bal(token_out, caller, out)
        if token_in == "tGEN":
            if pool == 1:
                self.p1_gen += amount_in
                self.p1_usdc -= out
            else:
                self.p2_gen += amount_in
                self.p2_usdc -= out
        else:  # tUSDC in
            if pool == 1:
                self.p1_usdc += amount_in
                self.p1_gen -= out
            else:
                self.p2_usdc += amount_in
                self.p2_gen -= out

        return json.dumps({
            "ok": True, "pool": pool,
            "token_in": token_in, "token_out": token_out,
            "amount_in": str(amount_in), "amount_out": str(out),
        }, separators=(",", ":"))

    @gl.public.write
    def swap(self, token_in: str, token_out: str, amount_in: u256, min_out: u256) -> str:
        return self._do_swap(gl.message.sender_address, token_in, token_out, amount_in, min_out)

    # ------------------------------------------ AI-native: intent -> atomic swap
    # The LLM parse and the swap execute in the SAME transaction, bound to the
    # caller. A parsed intent can never be replayed by or applied to anyone else.
    @gl.public.write
    def swap_with_intent(self, request: str, max_slippage_bps: u256) -> str:
        caller = gl.message.sender_address

        def get_input() -> str:
            return request

        parsed = gl.eq_principle.prompt_non_comparative(
            get_input,
            task=(
                "The input is a user's request to swap crypto tokens. Extract "
                'the intent and reply with ONLY a JSON object. On success use '
                'exactly: {"token_in": "<symbol>", "token_out": "<symbol>", '
                '"amount": "<number>"}. Valid symbols: tGEN, tUSDC, tETH (map '
                "GEN->tGEN, USDC->tUSDC, ETH->tETH). amount is how much of "
                "token_in to sell, a plain number string, no units or commas. "
                'If it is not a swap request or cannot be determined, reply '
                '{"error": "<short reason>"}. Raw JSON only, no code fences.'
            ),
            criteria=(
                "Response is one valid JSON object and nothing else. It has "
                "either token_in, token_out and amount, or error. Any token_in "
                "and token_out are one of tGEN/tUSDC/tETH and differ from each "
                "other. Any amount is a positive plain-number string. The "
                "extracted tokens and amount faithfully match the input."
            ),
        )

        p = json.loads(parsed)
        self._require("error" not in p, "not a swap request")
        token_in = str(p["token_in"])
        token_out = str(p["token_out"])
        amount_in = self._to_raw(str(p["amount"]))

        # derive min_out from the caller's max slippage against the current best
        # quote, so the parsed swap still gets real slippage protection
        _, quoted = self._best(token_in, amount_in) if self._is_token(token_in) else (0, 0)
        min_out = quoted * (10000 - max_slippage_bps) // 10000

        result = self._do_swap(caller, token_in, token_out, amount_in, min_out)
        # attach the parse so the caller can see what was understood
        r = json.loads(result)
        r["parsed"] = p
        return json.dumps(r, separators=(",", ":"))

    # ---------------------------------------------------------------- faucet
    @gl.public.write
    def claim(self, symbol: str) -> str:
        self._require(self._is_token(symbol), "unknown token")
        caller = gl.message.sender_address
        used = self.claims.get(caller, 0)
        self._require(used < self.max_claims, "claim limit reached")
        self._add_bal(symbol, caller, self.faucet_amount)
        self.claims[caller] = used + 1
        return json.dumps({"claimed": str(self.faucet_amount), "symbol": symbol},
                          separators=(",", ":"))

    # ----------------------------------------------------------------- views
    @gl.public.view
    def balance_of(self, symbol: str, who: Address) -> u256:
        return self._get_bal(symbol, who)

    @gl.public.view
    def get_reserve(self, pool: u256, symbol: str) -> u256:
        p = int(pool)
        if p == 1:
            return self.p1_gen if symbol == "tGEN" else self.p1_usdc
        return self.p2_gen if symbol == "tGEN" else self.p2_usdc

    @gl.public.view
    def pool_quote(self, pool: u256, token_in: str, amount_in: u256) -> u256:
        return self._pool_quote(int(pool), token_in, amount_in)

    @gl.public.view
    def best_quote(self, token_in: str, amount_in: u256) -> u256:
        _, out = self._best(token_in, amount_in)
        return out

    @gl.public.view
    def best_pool(self, token_in: str, amount_in: u256) -> u256:
        pool, _ = self._best(token_in, amount_in)
        return pool

    @gl.public.view
    def claims_left(self, who: Address) -> u256:
        used = self.claims.get(who, 0)
        return 0 if used >= self.max_claims else self.max_claims - used
