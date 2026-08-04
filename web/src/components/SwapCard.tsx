"use client";

import { useState, useEffect, useCallback } from "react";
import { useAccount } from "wagmi";
import { getWriteClient, ensureWalletAuthorized, type Eip1193Provider } from "@/config/genlayer";
import { DEX } from "@/config/contracts";
import { TransactionStatus } from "genlayer-js/types";

const BASE = 10n ** 18n;

function big(s: string | null | undefined): bigint {
  try { return s ? BigInt(s) : 0n; } catch { return 0n; }
}
function fmt(raw: bigint, places = 4): string {
  const whole = raw / BASE;
  const frac = (raw % BASE).toString().padStart(18, "0").slice(0, places);
  return `${whole.toLocaleString()}.${frac}`;
}
function toRaw(amount: string): bigint {
  if (!amount || isNaN(Number(amount))) return 0n;
  const [w = "0", f = ""] = amount.split(".");
  return BigInt(w || "0") * BASE + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
}

type StateResp = {
  reserves: { pool1: { gen: string; usdc: string }; pool2: { gen: string; usdc: string } };
  balances: { tGEN: string; tUSDC: string; tETH: string };
  claimsLeft: string | null;
  errors: string[];
};
type QuoteResp = {
  bestPool: string;
  bestOut: string;
  pools: { key: string; label: string; index: string; out: string }[];
  errors: string[];
};

// The two swappable directions over the single tGEN/tUSDC pair.
type Dir = "GEN_USDC" | "USDC_GEN";
const DIRS: Record<Dir, { tokenIn: "tGEN" | "tUSDC"; tokenOut: "tGEN" | "tUSDC" }> = {
  GEN_USDC: { tokenIn: "tGEN", tokenOut: "tUSDC" },
  USDC_GEN: { tokenIn: "tUSDC", tokenOut: "tGEN" },
};
const ICO: Record<string, { cls: string; glyph: string }> = {
  tGEN: { cls: "ico-gen", glyph: "G" },
  tUSDC: { cls: "ico-usdc", glyph: "$" },
};

const SLIPPAGE_BPS = 100; // 1% tolerance for both the typed and natural-language paths

export default function SwapCard() {
  const { address, isConnected, connector } = useAccount();

  const [dir, setDir] = useState<Dir>("GEN_USDC");
  const { tokenIn, tokenOut } = DIRS[dir];

  const [amountIn, setAmountIn] = useState("");
  const [state, setState] = useState<StateResp | null>(null);
  const [quote, setQuote] = useState<QuoteResp | null>(null);
  const [quoting, setQuoting] = useState(false);

  const [intentText, setIntentText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [parsed, setParsed] = useState<{ token_in?: string; token_out?: string; amount?: string } | null>(null);

  const [busy, setBusy] = useState(false);
  const [claiming, setClaiming] = useState<string | null>(null);
  const [status, setStatus] = useState<{ msg: string; kind: "" | "ok" | "err" }>({ msg: "", kind: "" });

  const activeProvider = async (): Promise<Eip1193Provider | undefined> => {
    try { return (await connector?.getProvider()) as Eip1193Provider | undefined; }
    catch { return undefined; }
  };

  const refresh = useCallback(async (fresh = false) => {
    try {
      const q = new URLSearchParams();
      if (address) q.set("address", address);
      if (fresh) q.set("fresh", "1");
      const res = await fetch(`/api/state${q.toString() ? `?${q}` : ""}`, { cache: "no-store" });
      const data: StateResp = await res.json();
      setState(data);
      if (data.errors?.length) console.warn("state errors:", data.errors);
    } catch (e) { console.error("state fetch failed:", e); }
  }, [address]);

  useEffect(() => { refresh(); }, [refresh]);

  const raw = toRaw(amountIn);

  const loadQuote = useCallback(async (rawAmount: bigint, sym: string) => {
    if (rawAmount <= 0n) { setQuote(null); return; }
    setQuoting(true);
    try {
      const res = await fetch(`/api/quote?tokenIn=${sym}&amount=${rawAmount.toString()}`, { cache: "no-store" });
      const data: QuoteResp = await res.json();
      setQuote(data);
      if (data.errors?.length) console.warn("quote errors:", data.errors);
    } catch (e) { console.error("quote fetch failed:", e); setQuote(null); }
    setQuoting(false);
  }, []);

  // Re-quote whenever the amount OR the direction changes.
  useEffect(() => {
    const t = setTimeout(() => { loadQuote(raw, tokenIn); }, 600);
    return () => clearTimeout(t);
  }, [amountIn, tokenIn, loadQuote, raw]);

  const balances = state?.balances;
  const balIn = big(tokenIn === "tGEN" ? balances?.tGEN : balances?.tUSDC);
  const balOut = big(tokenOut === "tGEN" ? balances?.tGEN : balances?.tUSDC);
  const bestOut = big(quote?.bestOut);
  const bestPool = quote?.bestPool ?? "0";
  const bestLabel = bestPool === "1" ? "Pool #1" : bestPool === "2" ? "Pool #2" : "";

  const flip = () => {
    setDir((d) => (d === "GEN_USDC" ? "USDC_GEN" : "GEN_USDC"));
    setAmountIn("");
    setQuote(null);
    setStatus({ msg: "", kind: "" });
  };

  // typed swap: one atomic call with a 1% min_out floor derived from the quote
  const doSwap = async () => {
    if (!address || raw <= 0n || bestOut <= 0n) return;
    setBusy(true);
    try {
      const provider = await activeProvider();
      await ensureWalletAuthorized(address, provider);
      const client = getWriteClient(address, provider);
      const minOut = (bestOut * BigInt(10000 - SLIPPAGE_BPS)) / 10000n;

      setStatus({ msg: "Swapping…", kind: "" });
      const tx = await client.writeContract({
        address: DEX, functionName: "swap",
        args: [tokenIn, tokenOut, raw, minOut], value: 0n,
      });
      await client.waitForTransactionReceipt({ hash: tx, status: TransactionStatus.ACCEPTED });

      setStatus({ msg: `Swapped for ${fmt(bestOut)} ${tokenOut} via ${bestLabel}`, kind: "ok" });
      setAmountIn("");
      setQuote(null);
      await refresh(true);
      setTimeout(() => { refresh(true); }, 4000);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setStatus({ msg: `Swap failed: ${m.slice(0, 100)}`, kind: "err" });
    }
    setBusy(false);
  };

  // natural language: parse AND swap atomically, in one caller-bound tx
  const doIntent = async () => {
    const text = intentText.trim();
    if (!text) return;
    if (!address) { setStatus({ msg: "Connect a wallet first, then say what you want to swap.", kind: "err" }); return; }
    setParsing(true);
    setParsed(null);
    setStatus({ msg: "Validators are reading and executing your request…", kind: "" });
    try {
      const provider = await activeProvider();
      await ensureWalletAuthorized(address, provider);
      const client = getWriteClient(address, provider);

      const tx = await client.writeContract({
        address: DEX, functionName: "swap_with_intent",
        args: [text, SLIPPAGE_BPS], value: 0n,
      });
      const receipt = await client.waitForTransactionReceipt({ hash: tx, status: TransactionStatus.ACCEPTED });

      // try to surface the parsed intent from the tx return payload
      let p: { token_in?: string; token_out?: string; amount?: string } | null = null;
      try {
        const raw0 = (receipt as unknown as { result?: { payload?: { readable?: string } } })?.result?.payload?.readable;
        if (raw0) { const obj = JSON.parse(raw0); p = obj.parsed ?? null; }
      } catch { /* ignore */ }
      setParsed(p);

      setStatus({ msg: "Parsed and swapped on-chain", kind: "ok" });
      setIntentText("");
      await refresh(true);
      setTimeout(() => { refresh(true); }, 4000);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setStatus({ msg: intentError(m), kind: "err" });
    }
    setParsing(false);
  };

  const doClaim = async (symbol: string) => {
    if (!address) return;
    setClaiming(symbol);
    setStatus({ msg: `Claiming ${symbol}…`, kind: "" });
    try {
      const provider = await activeProvider();
      await ensureWalletAuthorized(address, provider);
      const client = getWriteClient(address, provider);
      const tx = await client.writeContract({
        address: DEX, functionName: "claim", args: [symbol], value: 0n,
      });
      await client.waitForTransactionReceipt({ hash: tx, status: TransactionStatus.ACCEPTED });
      setStatus({ msg: `Claimed 1000 ${symbol}`, kind: "ok" });
      await refresh(true);
      setTimeout(() => { refresh(true); }, 4000);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setStatus({ msg: `Claim failed: ${m.slice(0, 100)}`, kind: "err" });
    }
    setClaiming(null);
  };

  const hasAmount = raw > 0n;
  const insufficient = hasAmount && raw > balIn;
  const canSwap = isConnected && hasAmount && bestOut > 0n && !insufficient && !busy && !quoting;

  const inIco = ICO[tokenIn];
  const outIco = ICO[tokenOut];

  return (
    <>
      {/* Natural-language panel — always visible, even when disconnected, so the
          AI-native entry point is the first thing a visitor sees. */}
      <div className="intent">
        <div className="intent-head">
          <span className="intent-title">Say it in plain English</span>
          <span className="intent-tag">parsed + swapped on-chain</span>
        </div>
        <div className="intent-row">
          <input
            className="intent-input"
            placeholder='e.g. "swap 20 tGEN for USDC" or "sell 5.5 USDC into GEN"'
            value={intentText}
            onChange={(e) => setIntentText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !parsing) doIntent(); }}
            disabled={parsing}
          />
          <button
            className="intent-btn"
            onClick={doIntent}
            disabled={parsing || !intentText.trim()}
            title={!isConnected ? "Connect a wallet to execute" : "Parse and swap in one transaction"}
          >
            {parsing ? "Working…" : isConnected ? "Swap" : "Connect to swap"}
          </button>
        </div>
        {parsed && (
          <div className="intent-out">
            <span className="intent-chip">{parsed.token_in}</span>
            <span className="intent-arrow">→</span>
            <span className="intent-chip">{parsed.token_out}</span>
            <span className="intent-amt">{parsed.amount}</span>
          </div>
        )}
        <p className="intent-note">
          A non-deterministic LLM call in the contract turns your sentence into a structured intent,
          every validator independently judges that parse, and only on consensus does the swap settle —
          all in the SAME transaction, bound to you. Ambiguous or non-swap text is rejected with no state change.
        </p>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Swap</span>
          <span className="card-tag"><span className="dot" />live on studionet</span>
        </div>

        <div className="field">
          <div className="field-top">
            <span>You pay</span>
            <span>Balance: {fmt(balIn, 2)} {tokenIn}</span>
          </div>
          <div className="field-row">
            <input
              className="amount-in"
              inputMode="decimal"
              placeholder="0"
              value={amountIn}
              onChange={(e) => setAmountIn(e.target.value.replace(/[^0-9.]/g, ""))}
            />
            <span className="token-pill">
              <span className={`token-ico ${inIco.cls}`}>{inIco.glyph}</span>{tokenIn}
            </span>
          </div>
        </div>

        <div className="arrow-wrap">
          <button className="arrow" onClick={flip} title="Flip direction" aria-label="Flip swap direction">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M8 3v10m0 0l-3.5-3.5M8 13l3.5-3.5" stroke="#8b5cf6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>

        <div className="field">
          <div className="field-top">
            <span>You receive</span>
            <span>Balance: {fmt(balOut, 2)} {tokenOut}</span>
          </div>
          <div className="field-row">
            <div className={`amount-out ${quoting ? "loading" : bestOut > 0n ? "" : "empty"}`}>
              {quoting ? "asking the aggregator…" : bestOut > 0n ? fmt(bestOut) : "0"}
            </div>
            <span className="token-pill">
              <span className={`token-ico ${outIco.cls}`}>{outIco.glyph}</span>{tokenOut}
            </span>
          </div>
        </div>

        {hasAmount && !quoting && quote && bestOut > 0n && (
          <div className="route">
            <div className="route-head">
              <span>Route chosen by <b>the DEX contract</b></span>
              <span>on-chain</span>
            </div>
            {quote.pools.map((p) => {
              const out = big(p.out);
              const isWin = p.index === bestPool;
              const pct = bestOut > 0n ? Number((out * 100n) / bestOut) : 0;
              return (
                <div key={p.key} className={`route-row ${isWin ? "win" : ""}`}>
                  <span className="route-name">
                    {p.label}{isWin && <span className="badge">BEST</span>}
                  </span>
                  <span className="route-bar-track">
                    <span className="route-bar" style={{ width: `${Math.max(Math.min(pct, 100), 4)}%` }} />
                  </span>
                  <span className="route-out">{out > 0n ? fmt(out, 2) : "—"}</span>
                </div>
              );
            })}
            <div className="route-meta">
              <span>Fee 0.30%</span>
              <span>1% max slippage</span>
            </div>
          </div>
        )}

        {!isConnected ? (
          <div className="connect-hint">Connect a wallet to swap — then claim test tokens from the faucet below</div>
        ) : (
          <button className="btn" disabled={!canSwap} onClick={doSwap}>
            {busy ? status.msg || "Working…"
              : insufficient ? `Insufficient ${tokenIn} — claim more below`
              : !hasAmount ? "Enter an amount"
              : quoting ? "Getting the best route…"
              : bestOut <= 0n ? "No route available"
              : `Swap ${tokenIn} → ${tokenOut}`}
          </button>
        )}
      </div>

      {isConnected && (
        <div className="faucet">
          <p className="faucet-title">
            Test token faucet{state?.claimsLeft ? ` · ${state.claimsLeft} claims left` : ""}
          </p>
          <div className="faucet-row">
            {["tGEN", "tUSDC", "tETH"].map((s) => (
              <button key={s} className="faucet-btn" disabled={!!claiming} onClick={() => doClaim(s)}>
                {claiming === s ? "Claiming…" : `Claim ${s}`}
              </button>
            ))}
          </div>
        </div>
      )}

      {status.msg && !busy && !parsing && <div className={`status ${status.kind}`}>{status.msg}</div>}
    </>
  );
}

// Turn raw contract/RPC errors into a short, human message. The contract raises
// its own reasons ("not a swap", "ambiguous amount", "missing amount…", etc.)
// via UserError, so we surface those verbatim when we can find them.
function intentError(m: string): string {
  const known = [
    "not a swap", "ambiguous amount", "missing amount or token_out",
    "malformed intent", "unknown token in intent", "amount must be > 0",
    "insufficient balance", "slippage",
  ];
  const hit = known.find((k) => new RegExp(k, "i").test(m));
  if (hit) {
    if (/not a swap|malformed intent/i.test(hit)) return "That wasn't understood as a swap. Try e.g. \"swap 20 tGEN for USDC\".";
    if (/ambiguous|missing amount/i.test(hit)) return "The request was ambiguous — say exactly how much and which tokens.";
    if (/insufficient balance/i.test(hit)) return "Not enough balance — claim test tokens from the faucet.";
    if (/slippage/i.test(hit)) return "Price moved past the 1% slippage limit. Try again.";
    return hit;
  }
  return `Failed: ${m.slice(0, 100)}`;
}
