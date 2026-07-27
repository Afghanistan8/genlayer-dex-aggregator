# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
Faucet - dispenses test tokens so anyone can try the aggregator.

What this contract actually does (source of truth):
  - the owner registers each token by symbol -> token address
  - a caller may claim a FIXED `amount` of a registered token
  - each address is capped at `max_claims` lifetime claims (anti-drain)
  - claiming calls the token contract's mint(), so the Faucet must be set
    as that token's minter first (token.set_minter(faucet_address))
The cap is claim-COUNT based (no time/clock dependency), so it is fully
deterministic and reproducible across validators.

Storage note (important): GenVM pre-allocates every storage collection field
(TreeMap, DynArray, ...) BEFORE __init__ runs. You must NOT construct them
yourself - doing so collides with the already-allocated slot. So __init__
assigns only the scalar fields; `tokens` and `claims_made` start empty on
their own.
"""

from genlayer import *
from dataclasses import dataclass


@allow_storage
@dataclass
class TokenEntry:
    symbol: str
    address: Address


class Faucet(gl.Contract):
    owner: Address
    amount: u256                          # raw units minted per claim (includes 18 decimals)
    max_claims: u256                      # per-address lifetime claim cap
    tokens: DynArray[TokenEntry]          # symbol -> token contract address (linear scan)
    claims_made: TreeMap[Address, u256]   # user -> claims used so far

    def __init__(self, amount: u256, max_claims: u256):
        # scalars only - the collection fields are already allocated & empty
        self.owner = gl.message.sender_address
        self.amount = amount
        self.max_claims = max_claims

    # ---------------- owner ----------------
    @gl.public.write
    def register_token(self, symbol: str, token_address: Address) -> None:
        assert gl.message.sender_address == self.owner, "only owner"
        for entry in self.tokens:
            if entry.symbol == symbol:
                entry.address = token_address
                return
        self.tokens.append(TokenEntry(symbol, token_address))

    # ---------------- views ----------------
    @gl.public.view
    def claims_left(self, user: Address) -> u256:
        used = self.claims_made.get(user, 0)
        if used >= self.max_claims:
            return 0
        return self.max_claims - used

    @gl.public.view
    def token_address(self, symbol: str) -> Address:
        for entry in self.tokens:
            if entry.symbol == symbol:
                return entry.address
        assert False, "unknown token"

    # ---------------- claim ----------------
    @gl.public.write
    def claim(self, symbol: str) -> str:
        user = gl.message.sender_address
        used = self.claims_made.get(user, 0)
        assert used < self.max_claims, "claim limit reached"

        token_addr = None
        for entry in self.tokens:
            if entry.symbol == symbol:
                token_addr = entry.address
                break
        assert token_addr is not None, "unknown token"

        token = gl.get_contract_at(token_addr)
        token.emit().mint(user, self.amount)   # Faucet is the token's minter

        self.claims_made[user] = used + 1
        return f"minted {self.amount} {symbol}"
