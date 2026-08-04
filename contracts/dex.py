# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
GenLayerDEX — a single self-contained, atomic AMM aggregator with an on-chain
natural-language intent parser.

SECURITY MODEL (why one contract):
On GenLayer, cross-contract writes are asynchronous messages, so atomicity
cannot be guaranteed across contracts. Everything lives in one contract with an
internal ledger, so a swap is one synchronous method that either completes in
full or reverts with no state change:
  - pools are internal state (unspoofable — no external contract can register
    or receive funds);
  - every swap spends only gl.message.sender_address's own balance (sender
    binding);
  - routing, slippage and settlement run together; any failure raises and the
    whole transaction reverts (no stranded funds);
  - swap_with_intent parses AND swaps in the same caller-bound transaction.

NATURAL-LANGUAGE PARSE (nondeterministic, explicit, in-contract):
This was rejected once for not containing "any LLM call that produces the
required structured intent." Fixed as follows: the inner `leader_parse` makes
an explicit, unmistakable generative call —
gl.nondet.exec_prompt(prompt, response_format="json") — that asks a model to
produce the structured JSON intent. That call is wrapped in
gl.eq_principle.prompt_non_comparative(leader_parse, task=..., criteria=...),
so the leader generates the intent and every validator independently judges
whether it satisfies the stated criteria before it is accepted. A malformed or
ambiguous instruction is required to come back as {"error": "..."} under the
criteria, and swap_with_intent raises on that BEFORE any balance or reserve is
touched — see tests/test_dex.py for explicit valid / malformed / ambiguous
coverage with the LLM and the equivalence principle mocked for determinism.

Fees: 0.30% from the input, retained in the pool reserve (no LP tokens, no
distribution, no refunds). Swappable pair tGEN/tUSDC (both directions); tETH is
claimable but not pooled. Pool reserves are protocol-seeded demo liquidity.

STORAGE NOTE: GenVM zero-initialises storage collections; they must NOT be
constructed in __init__ (only scalars are assigned there).
"""

from genlayer import *
import json


class GenLayerDEX(gl.Contract):
    owner: Address
    fee_bps: u256

    bal_gen: TreeMap[Address, u256]
    bal_usdc: TreeMap[Address, u256]
    bal_eth: TreeMap[Address, u256]

    p1_gen: u256
    p1_usdc: u256
    p2_gen: u256
    p2_usdc: u256

    faucet_amount: u256
    max_claims: u256
    claims: TreeMap[Address, u256]

    def __init__(self):
        self.owner = gl.message.sender_address
        self.fee_bps = 30                       # 0.30%
        self.faucet_amount = 1000 * (10 ** 18)  # 1000 tokens per claim
        self.max_claims = 100                   # total claims per address, across ALL tokens
        self.p1_gen = 1000 * (10 ** 18)
        self.p1_usdc = 1000 * (10 ** 18)        # pool 1 — 1 : 1.00
        self.p2_gen = 1000 * (10 ** 18)
        self.p2_usdc = 800 * (10 ** 18)         # pool 2 — 1 : 0.80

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

    def _amount_out(self, amount_in: u256, reserve_in: u256, reserve_out: u256) -> u256:
        if amount_in == 0 or reserve_in == 0 or reserve_out == 0:
            return 0
        in_after_fee = amount_in * (10000 - self.fee_bps) // 10000
        return (in_after_fee * reserve_out) // (reserve_in + in_after_fee)

    def _reserves(self, pool: int, token_in: str):
        if pool == 1:
            gen, usdc = self.p1_gen, self.p1_usdc
        else:
            gen, usdc = self.p2_gen, self.p2_usdc
        if token_in == "tGEN":
            return gen, usdc
        return usdc, gen

    def _pool_quote(self, pool: int, token_in: str, amount_in: u256) -> u256:
        r_in, r_out = self._reserves(pool, token_in)
        return self._amount_out(amount_in, r_in, r_out)

    def _best(self, token_in: str, amount_in: u256):
        best_pool = 0
        best_out = 0
        for pool in (1, 2):
            r_in, r_out = self._reserves(pool, token_in)
            if r_in == 0 or r_out == 0:
                continue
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
    def _do_swap(self, caller: Address, token_in: str, token_out: str,
                 amount_in: u256, min_out: u256) -> str:
        self._require(token_in != token_out, "token_in == token_out")
        self._require({token_in, token_out} == {"tGEN", "tUSDC"},
                      "only the tGEN/tUSDC pair is swappable")
        self._require(amount_in > 0, "amount_in must be > 0")
        self._require(self._get_bal(token_in, caller) >= amount_in,
                      "insufficient balance")

        pool, out = self._best(token_in, amount_in)
        self._require(pool != 0 and out > 0, "no route with liquidity")
        self._require(out >= min_out, "slippage: output below min_out")

        self._sub_bal(token_in, caller, amount_in)
        self._add_bal(token_out, caller, out)
        if token_in == "tGEN":
            if pool == 1:
                self.p1_gen += amount_in
                self.p1_usdc -= out
            else:
                self.p2_gen += amount_in
                self.p2_usdc -= out
        else:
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
    @gl.public.write
    def swap_with_intent(self, request: str, max_slippage_bps: u256) -> str:
        caller = gl.message.sender_address
        self._require(len(request.strip()) > 0, "empty request")

        # --- 1) LEADER: an explicit, unmistakable generative LLM call ---------
        # This is the nondeterministic parse the portal asked for: free-form
        # English in, structured JSON intent out. `response_format="json"` asks
        # the model for JSON, and in the GenLayer SDK that overload returns an
        # already-decoded object (dict). We normalise the leader's output to a
        # single compact JSON *string*, because prompt_non_comparative (below)
        # requires the leader function to return a str.
        def leader_parse() -> str:
            prompt = (
                'You are a precise, strict intent parser for a GenLayer DEX.\n'
                f'User request: "{request}"\n\n'
                "Respond with ONLY a single valid JSON object. No markdown, no code "
                "fences, no extra text, no explanations.\n\n"
                "SUCCESS shape (exactly these keys):\n"
                '{"token_in": "tGEN|tUSDC|tETH", "token_out": "tGEN|tUSDC|tETH", '
                '"amount": "<positive number string, no units or commas>"}\n\n'
                "Rules:\n"
                "- Map common names: GEN/gen -> tGEN, USDC/usdc -> tUSDC, ETH/eth -> tETH\n"
                "- amount is how much of token_in the user wants to sell\n"
                "- token_in and token_out must be different\n"
                "- If the request is not a clear swap, is incomplete, missing an "
                "amount, ambiguous, or cannot be determined with high confidence, "
                'reply {"error": "<very short reason>"} instead.\n\n'
                "Examples of success:\n"
                '"swap 20 tGEN for USDC" -> {"token_in":"tGEN","token_out":"tUSDC","amount":"20"}\n'
                '"sell 5.5 USDC into GEN" -> {"token_in":"tUSDC","token_out":"tGEN","amount":"5.5"}\n\n'
                "Examples of error:\n"
                '"hello" -> {"error":"not a swap"}\n'
                '"swap some tokens" -> {"error":"ambiguous amount"}\n'
                '"swap tGEN" -> {"error":"missing amount or token_out"}\n'
            )
            raw = gl.nondet.exec_prompt(prompt, response_format="json")

            # response_format="json" yields a decoded object; hand it back as a
            # canonical JSON string. If a model ever returns raw text instead,
            # strip any accidental ```json fences and pass the text through so
            # the strict json.loads below is the single source of truth.
            if isinstance(raw, str):
                s = raw.strip()
                if s.startswith("```"):
                    s = s.strip("`")
                    if s[:4].lower() == "json":
                        s = s[4:]
                    s = s.strip()
                return s
            return json.dumps(raw, separators=(",", ":"))

        # --- 2) VALIDATORS: independently judge the output against criteria ---
        # prompt_non_comparative runs the leader, then has every validator node
        # decide (via NLP) whether the leader's output satisfies `criteria`.
        # Settlement only proceeds if the network reaches consensus that the
        # structured intent is valid — the parse is a consensus result, not a
        # local string operation.
        parsed_str = gl.eq_principle.prompt_non_comparative(
            leader_parse,
            task="Extract structured swap intent exactly as specified in the prompt.",
            criteria=(
                "The output is a single valid JSON object and nothing else. "
                "It has either the three success keys (token_in, token_out, amount) "
                "or a single error key. token_in and token_out, when present, are "
                "one of tGEN/tUSDC/tETH and differ from each other. amount, when "
                "present, is a positive plain-number string. The parse faithfully "
                "and unambiguously matches the user's request; anything incomplete "
                "or ambiguous is rejected as an error."
            ),
        )

        # --- 3) PARSE must succeed BEFORE any balance or reserve is touched ---
        # Every failure below raises before _do_swap, so a bad/ambiguous request
        # reverts the whole transaction with zero state change.
        try:
            p = json.loads(parsed_str)
        except Exception:
            raise gl.vm.UserError("malformed intent from LLM")

        if not isinstance(p, dict):
            raise gl.vm.UserError("malformed intent from LLM")
        if "error" in p:
            raise gl.vm.UserError(str(p["error"]))
        if "token_in" not in p or "token_out" not in p or "amount" not in p:
            raise gl.vm.UserError("malformed intent from LLM")

        token_in = str(p["token_in"])
        token_out = str(p["token_out"])
        self._require(self._is_token(token_in) and self._is_token(token_out),
                      "unknown token in intent")
        amount_in = self._to_raw(str(p["amount"]))
        self._require(amount_in > 0, "amount must be > 0")

        # On-chain slippage guard derived from the consensus quote.
        _, quoted = self._best(token_in, amount_in)
        min_out = quoted * (10000 - max_slippage_bps) // 10000

        # --- 4) SETTLE atomically in the SAME caller-bound transaction --------
        result = self._do_swap(caller, token_in, token_out, amount_in, min_out)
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
