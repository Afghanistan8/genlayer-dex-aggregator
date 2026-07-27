# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
TestToken - a minimal mintable, transferable token for the Bradbury sandbox.

What this contract actually does (this is the source of truth; README / UI /
scripts must describe ONLY what is implemented here):
  - balances are tracked per address
  - the `minter` (set to the Faucet after deploy) can create new tokens
  - anyone can transfer tokens they hold
There is NO fee, NO burn, and NO refund logic. Do not claim any of those
anywhere unless they are added to this file first.
"""

from genlayer import *


class TestToken(gl.Contract):
    # metadata
    name: str
    symbol: str
    decimals: u256
    total_supply: u256

    # access control
    owner: Address        # deployer; can reassign the minter
    minter: Address       # only this address may mint (set to the Faucet post-deploy)

    # state
    balances: TreeMap[Address, u256]

    def __init__(self, name: str, symbol: str):
        self.name = name
        self.symbol = symbol
        self.decimals = 18
        self.total_supply = 0
        self.owner = gl.message.sender_address
        self.minter = gl.message.sender_address   # owner is the initial minter
        # NOTE: `balances` is a storage TreeMap - GenVM pre-allocates it before
        # __init__ runs, so we must NOT construct it here (self.balances =
        # TreeMap() would collide with the already-allocated slot). It starts
        # empty on its own.

    # ---------------- views ----------------
    @gl.public.view
    def balance_of(self, account: Address) -> u256:
        return self.balances.get(account, 0)

    @gl.public.view
    def get_total_supply(self) -> u256:
        return self.total_supply

    @gl.public.view
    def get_minter(self) -> Address:
        return self.minter

    # ---------------- owner ----------------
    @gl.public.write
    def set_minter(self, new_minter: Address) -> None:
        assert gl.message.sender_address == self.owner, "only owner"
        self.minter = new_minter

    # ---------------- minter ----------------
    @gl.public.write
    def mint(self, to: Address, amount: u256) -> None:
        assert gl.message.sender_address == self.minter, "only minter"
        self.balances[to] = self.balances.get(to, 0) + amount
        self.total_supply += amount

    # ---------------- transfers ----------------
    @gl.public.write
    def transfer(self, to: Address, amount: u256) -> bool:
        sender = gl.message.sender_address
        bal = self.balances.get(sender, 0)
        assert bal >= amount, "insufficient balance"
        self.balances[sender] = bal - amount
        self.balances[to] = self.balances.get(to, 0) + amount
        return True
