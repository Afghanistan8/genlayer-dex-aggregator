# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

"""
PoolRegistry - the discovery layer for the aggregator.

What this contract actually does (source of truth):
  - anyone can register a pool under a pair label (e.g. "tGEN/tUSDC")
  - it stores (pair, pool_address) entries in a flat list
  - it exposes read methods so the aggregator can enumerate pools for a pair
This is how "synchronise every DEX" works in practice: the aggregator reads
this registry, so any new pool that registers is picked up automatically with
no change to the aggregator.

Registration is permissionless (any pool can list itself). There are no fees,
bonds, or refunds anywhere in this contract.

Storage note: `entries` is a storage DynArray; GenVM pre-allocates it before
__init__ runs, so it is NOT constructed here (that would collide) — it starts
empty on its own. Only the scalar `owner` is assigned in __init__.
"""

from genlayer import *
from dataclasses import dataclass


@allow_storage
@dataclass
class PoolEntry:
    pair: str
    pool: Address


class PoolRegistry(gl.Contract):
    owner: Address
    entries: DynArray[PoolEntry]

    def __init__(self):
        self.owner = gl.message.sender_address
        # `entries` starts empty automatically — do NOT construct it.

    # ---------------- register ----------------
    @gl.public.write
    def register_pool(self, pair: str, pool: Address) -> None:
        # permissionless + idempotent: skip if this exact (pair, pool) exists
        for e in self.entries:
            if e.pair == pair and e.pool == pool:
                return
        self.entries.append(PoolEntry(pair, pool))

    # ---------------- reads ----------------
    @gl.public.view
    def pool_count(self) -> u256:
        return len(self.entries)

    @gl.public.view
    def get_pool(self, index: u256) -> Address:
        return self.entries[index].pool

    @gl.public.view
    def get_pair(self, index: u256) -> str:
        return self.entries[index].pair
