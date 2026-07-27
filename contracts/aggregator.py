# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
DexAggregator — routing brain + natural-language intent layer.

What this contract actually does (source of truth):

  ROUTING (deterministic)
  - reads the PoolRegistry to find every pool registered for a pair
  - asks each of those pools to quote the SAME swap (quote_a_for_b)
  - returns the pool offering the best output, and that best output amount

  INTENT (AI-native, non-deterministic)
  - parse_swap_intent() takes a free-form request like
    "swap 50 tGEN for USDC" and turns it into structured JSON
  - the parse runs through gl.eq_principle.prompt_non_comparative, so the
    LEADER performs the extraction with an LLM and every VALIDATOR
    independently judges whether the result honours the stated criteria.
    Agreement is reached on MEANING, not on byte-identical text — which is
    the only way an LLM output can be settled on-chain.
  - the accepted parse is stored in `last_intent` as an on-chain record

This contract does NOT move tokens or hold funds. It decides where a swap
should go; the caller executes against the returned pool using that pool's
own transfer + swap_a_for_b path. There are NO fees, bonds, or refunds
anywhere in this contract.
"""

from genlayer import *


class DexAggregator(gl.Contract):
    owner: Address
    registry: Address
    last_intent: str      # most recent accepted natural-language parse (JSON)

    def __init__(self, registry: Address):
        # scalars only — this contract declares no storage collections
        self.owner = gl.message.sender_address
        self.registry = registry
        self.last_intent = ""

    # ================= deterministic routing =================

    def _best(self, pair: str, amount_in: u256):
        reg = gl.get_contract_at(self.registry)
        count = reg.view().pool_count()
        best_addr = self.registry     # placeholder until a pool is found
        best_out = 0
        found = False
        i = 0
        while i < count:
            if reg.view().get_pair(i) == pair:
                pool_addr = reg.view().get_pool(i)
                out = gl.get_contract_at(pool_addr).view().quote_a_for_b(amount_in)
                if (not found) or (out > best_out):
                    best_out = out
                    best_addr = pool_addr
                    found = True
            i += 1
        assert found, "no pool registered for this pair"
        return best_addr, best_out

    @gl.public.view
    def best_pool(self, pair: str, amount_in: u256) -> Address:
        addr, _ = self._best(pair, amount_in)
        return addr

    @gl.public.view
    def best_quote(self, pair: str, amount_in: u256) -> u256:
        _, out = self._best(pair, amount_in)
        return out

    @gl.public.write
    def find_best_pool(self, pair: str, amount_in: u256) -> Address:
        addr, _ = self._best(pair, amount_in)
        return addr

    @gl.public.write
    def find_best_quote(self, pair: str, amount_in: u256) -> u256:
        _, out = self._best(pair, amount_in)
        return out

    # ================= AI-native intent parsing =================

    @gl.public.write
    def parse_swap_intent(self, request: str) -> str:
        """
        Turn a free-form swap request into structured JSON, with the result
        agreed by the validator committee via the equivalence principle.

        Returns a JSON string, either:
          {"token_in": "tGEN", "token_out": "tUSDC", "amount": "50"}
        or, when the request cannot be understood as a swap:
          {"error": "<short reason>"}
        """

        # The function passed to prompt_non_comparative returns the INPUT.
        # The LLM then performs `task` on it (this is the documented pattern).
        def get_input() -> str:
            return request

        parsed = gl.eq_principle.prompt_non_comparative(
            get_input,
            task=(
                "The input is a user's request to swap crypto tokens. "
                "Extract the swap intent and reply with ONLY a JSON object. "
                'On success use exactly these keys: {"token_in": "<symbol>", '
                '"token_out": "<symbol>", "amount": "<number>"}. '
                "The only valid symbols are tGEN, tUSDC and tETH; map obvious "
                "aliases (GEN to tGEN, USDC to tUSDC, ETH to tETH). "
                '"amount" is how much of token_in to sell, as a plain number '
                "string with no units, commas or symbols. "
                "If the input is not a swap request, or the tokens or amount "
                'cannot be determined, reply with {"error": "<short reason>"}. '
                "Output raw JSON only: no markdown code fences, no commentary."
            ),
            criteria=(
                "The response is a single valid JSON object and nothing else. "
                "It has either the keys token_in, token_out and amount, or the key error. "
                "Any token_in and token_out values are one of tGEN, tUSDC, tETH, "
                "and they are not the same as each other. "
                "Any amount is a positive number written as a plain string. "
                "The extracted tokens and amount faithfully match what the input asked for. "
                "There is no text outside the JSON object."
            ),
        )

        self.last_intent = parsed
        return parsed

    @gl.public.view
    def get_last_intent(self) -> str:
        return self.last_intent
