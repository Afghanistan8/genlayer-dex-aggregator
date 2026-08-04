"""
Shared pytest setup for GenLayerDEX Direct-Mode tests.

Direct Mode runs the contract in-process with the real GenVM runner and lets us
mock the nondeterministic parts. Three environment quirks have to be handled for
the suite to be deterministic and reproducible; all of them live here so the
tests themselves stay clean:

1. Pin the GenVM runner.
   gltest downloads the GenVM "universal" runner tarball and adds it to
   sys.path. By default it follows GitHub's `releases/latest`, which currently
   resolves to a candidate build that does NOT ship `genvm-universal.tar.xz`
   (the download 404s). We pin a release that does (v0.2.16, override with the
   GLTEST_SDK_VERSION env var) so the suite is reproducible and offline-friendly
   once cached.

2. Keep the runner on sys.path for every test.
   gltest evicts the SDK from sys.path AND from sys.modules after each test
   (its VM teardown). The next test's `direct_owner` / `direct_vm.sender`
   fixtures call `create_address()`, which only returns a real `Address` when
   `genlayer.py.types` is importable — otherwise it silently degrades to raw
   `bytes`, and raw bytes passed to an `Address`-typed view (e.g.
   `balance_of(symbol, who)`) break the on-chain TreeMap key comparison. The
   autouse `_reload_sdk_path` fixture re-adds the runner before every test.

3. Make the equivalence principle deterministic.
   `swap_with_intent` wraps its LLM call in
   `gl.eq_principle.prompt_non_comparative`. On-chain, that runs an
   NLP-based leader/validator consensus round; in Direct Mode there is no
   validator set, and the underlying template call is not serviced, so it would
   return None. The autouse `_mock_equivalence_principle` fixture installs a
   gl_call hook that resolves the leader's template call to the leader's own
   structured output — i.e. "the network agreed with the parse". Combined with
   `direct_vm.mock_llm(...)` (which mocks the inner exec_prompt) this makes the
   whole nondeterministic path reproducible without a live model or validators.

None of this changes contract logic; it only makes the nondeterministic layers
deterministic for testing, exactly like `mock_llm`.
"""

import os
from pathlib import Path

import pytest
from gltest.direct.sdk_loader import setup_sdk_paths

# Pin a GenVM release that ships the universal runner tarball.
SDK_VERSION = os.environ.get("GLTEST_SDK_VERSION", "v0.2.16")

# Resolve relative to this file so `pytest` works from any working directory.
_CONTRACT = Path(__file__).resolve().parent.parent / "contracts" / "dex.py"


def _load_sdk() -> None:
    """Download (if needed), extract, and put the pinned runner on sys.path."""
    setup_sdk_paths(_CONTRACT, SDK_VERSION)


# Load once at import so the very first test's address fixtures are correct, and
# so the version-less deploy() calls reuse this cached version instead of the
# broken `latest`.
_load_sdk()


@pytest.fixture(autouse=True)
def _reload_sdk_path():
    """Re-add the SDK to sys.path before each test (gltest strips it on teardown)."""
    _load_sdk()
    yield


def _equivalence_principle_hook(vm, request):
    """
    Resolve gl.eq_principle.prompt_non_comparative deterministically in Direct Mode.

    The principle's leader emits an ``ExecPromptTemplate`` gl_call carrying the
    text it wants judged. We make the leader "agree" by returning that same text
    (``EqNonComparativeLeader``), and have any validator step agree
    (``EqNonComparativeValidator``). Returning ``None`` for anything else lets
    gltest handle it normally. This is the equivalence-principle analogue of
    ``mock_llm``.
    """
    if isinstance(request, dict) and "ExecPromptTemplate" in request:
        template = request["ExecPromptTemplate"]
        kind = template.get("template")
        if kind == "EqNonComparativeLeader":
            return {"ok": template.get("input")}
        if kind == "EqNonComparativeValidator":
            return {"ok": True}
    return None


@pytest.fixture(autouse=True)
def _mock_equivalence_principle(direct_vm):
    """Install the equivalence-principle hook for every test that uses the VM."""
    direct_vm._gl_call_hook = _equivalence_principle_hook
    yield
