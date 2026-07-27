# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
Pool - a single constant-product AMM (x * y = k) holding one token pair.
This is a MOCK DEX pool: several of these, seeded with different reserve
ratios, give the aggregator something real to route across.

What this contract actually does (source of truth):
  - holds two tokens (token_a, token_b) and tracks their reserves
  - charges a fee of `fee_bps` basis points on the input amount
    (e.g. fee_bps = 30 means a 0.30% fee; there is no other fee anywhere)
  - swaps use a PUSH model: the caller FIRST transfers `amount_in` of the
    input token to this pool address, THEN calls the swap method. The pool
    verifies it received the tokens, sends the output token out, and updates
    reserves. No approve/allowance is required.
  - liquidity is seeded the same way: transfer both tokens to the pool, then
    call sync_liquidity() to book the received balances as reserves.
The fee stays in the pool (it grows the reserves); it is NOT distributed or
refunded. Do not claim LP-fee payouts or refunds unless that code is added.
"""

from genlayer import *


class Pool(gl.Contract):
    owner: Address
    token_a: Address
    token_b: Address
    reserve_a: u256
    reserve_b: u256
    fee_bps: u256          # basis points, e.g. 30 = 0.30%

    def __init__(self, token_a: Address, token_b: Address, fee_bps: u256):
        self.owner = gl.message.sender_address
        self.token_a = token_a
        self.token_b = token_b
        self.reserve_a = 0
        self.reserve_b = 0
        self.fee_bps = fee_bps

    # ---------------- views ----------------
    @gl.public.view
    def get_reserve_a(self) -> u256:
        return self.reserve_a

    @gl.public.view
    def get_reserve_b(self) -> u256:
        return self.reserve_b

    @gl.public.view
    def get_token_a(self) -> Address:
        return self.token_a

    @gl.public.view
    def get_token_b(self) -> Address:
        return self.token_b

    @gl.public.view
    def quote_a_for_b(self, amount_in: u256) -> u256:
        return self._amount_out(amount_in, self.reserve_a, self.reserve_b)

    @gl.public.view
    def quote_b_for_a(self, amount_in: u256) -> u256:
        return self._amount_out(amount_in, self.reserve_b, self.reserve_a)

    # deterministic constant-product output, fee applied to the input
    def _amount_out(self, amount_in: u256, reserve_in: u256, reserve_out: u256) -> u256:
        if amount_in == 0 or reserve_in == 0 or reserve_out == 0:
            return 0
        in_after_fee = amount_in * (10000 - self.fee_bps) // 10000
        return (in_after_fee * reserve_out) // (reserve_in + in_after_fee)

    # ---------------- liquidity ----------------
    # Transfer token_a and token_b to this pool first, then call this to book
    # the received balances as the current reserves.
    @gl.public.write
    def sync_liquidity(self) -> u256:
        self.reserve_a = gl.get_contract_at(self.token_a).view().balance_of(self.address)
        self.reserve_b = gl.get_contract_at(self.token_b).view().balance_of(self.address)
        return self.reserve_a

    # ---------------- swaps (push model) ----------------
    @gl.public.write
    def swap_a_for_b(self, amount_in: u256, min_out: u256, to: Address) -> u256:
        received = gl.get_contract_at(self.token_a).view().balance_of(self.address) - self.reserve_a
        assert received >= amount_in, "token_a not received: transfer amount_in to the pool first"
        out = self._amount_out(amount_in, self.reserve_a, self.reserve_b)
        assert out >= min_out, "slippage: output below min_out"
        assert out <= self.reserve_b, "insufficient liquidity"
        gl.get_contract_at(self.token_b).emit().transfer(to, out)
        self.reserve_a = self.reserve_a + amount_in
        self.reserve_b = self.reserve_b - out
        return out

    @gl.public.write
    def swap_b_for_a(self, amount_in: u256, min_out: u256, to: Address) -> u256:
        received = gl.get_contract_at(self.token_b).view().balance_of(self.address) - self.reserve_b
        assert received >= amount_in, "token_b not received: transfer amount_in to the pool first"
        out = self._amount_out(amount_in, self.reserve_b, self.reserve_a)
        assert out >= min_out, "slippage: output below min_out"
        assert out <= self.reserve_a, "insufficient liquidity"
        gl.get_contract_at(self.token_a).emit().transfer(to, out)
        self.reserve_b = self.reserve_b + amount_in
        self.reserve_a = self.reserve_a - out
        return out
