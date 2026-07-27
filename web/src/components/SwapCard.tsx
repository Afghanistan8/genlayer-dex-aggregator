"use client";

import { useState, useEffect, useCallback } from "react";
import { useAccount } from "wagmi";
import { getWriteClient, addr, ensureWalletAuthorized, type Eip1193Provider } from "@/config/genlayer";
import { TransactionStatus } from "genlayer-js/types";
import { CONTRACTS } from "@/config/contracts";

/* ---------- formatting only — no routing math lives in the browser ---------- */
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
  pools: Record<string, { a: string; b: string }>;
  balances: { tGEN: string; tUSDC: string };
  claimsLeft: string | null;
  lastIntent: string | null;
  errors: string[];
};

type QuoteResp = {
  bestPool: string | null;
  bestOut: string;
  pools: { key: string; label: string; address: string; out: string }[];
  errors: string[];
};

export default function SwapCard() {
  const { address, isConnected, connector } = useAccount();

  /** Provider of the wallet the user picked in RainbowKit (EIP-6963). */
  const activeProvider = async (): Promise<Eip1193Provider | undefined> => {
    try {
      return (await connector?.getProvider()) as Eip1193Provider | undefined;
    } catch {
      return undefined;
    }
  };

  const [amountIn, setAmountIn] = useState("");
  const [state, setState] = useState<StateResp | null>(null);
  const [quote, setQuote] = useState<QuoteResp | null>(null);
  const [quoting, setQuoting] = useState(false);

  const [intentText, setIntentText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [parsed, setParsed] = useState<{ token_in?: string; token_out?: string; amount?: string; error?: string } | null>(null);

  const [busy, setBusy] = useState(false);
  const [claiming, setClaiming] = useState<string | null>(null);
  const [status, setStatus] = useState<{ msg: string; kind: "" | "ok" | "err" }>({ msg: "", kind: "" });

  /* ---- balances + reserves (server-side reads) ---- */
  const refresh = useCallback(async (fresh = false) => {
    try {
      const q = new URLSearchParams();
      if (address) q.set("address", address);
      if (fresh) q.set("fresh", "1");
      const res = await fetch(`/api/state${q.toString() ? `?${q}` : ""}`, { cache: "no-store" });
      const data: StateResp = await res.json();
      setState(data);
      if (data.errors?.length) console.warn("state read errors:", data.errors);
    } catch (e) {
      console.error("state fetch failed:", e);
    }
  }, [address]);

  useEffect(() => { refresh(); }, [refresh]);

  /* ---- the route itself comes from the aggregator contract, on-chain ---- */
  const raw = toRaw(amountIn);

  const loadQuote = useCallback(async (rawAmount: bigint) => {
    if (rawAmount <= 0n) { setQuote(null); return; }
    setQuoting(true);
    try {
      const res = await fetch(`/api/quote?amount=${rawAmount.toString()}`, { cache: "no-store" });
      const data: QuoteResp = await res.json();
      setQuote(data);
      if (data.errors?.length) console.warn("quote errors:", data.errors);
    } catch (e) {
      console.error("quote fetch failed:", e);
      setQuote(null);
    }
    setQuoting(false);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => { loadQuote(raw); }, 600);
    return () => clearTimeout(t);
  }, [amountIn, loadQuote, raw]);

  const balIn = big(state?.balances.tGEN);
  const balOut = big(state?.balances.tUSDC);
  const bestOut = big(quote?.bestOut);
  const bestPool = quote?.bestPool ?? null;
  const bestLabel = quote?.pools.find(
    (p) => p.address.toLowerCase() === (bestPool ?? "").toLowerCase()
  )?.label;

  /* ---- AI intent ---- */
  const doParse = async () => {
    const text = intentText.trim();
    if (!address || !text) return;
    setParsing(true);
    setParsed(null);
    setStatus({ msg: "Validators are reading your request…", kind: "" });
    try {
      const provider = await activeProvider();
      await ensureWalletAuthorized(address, provider);
      const client = getWriteClient(address, provider);
      const tx = await client.writeContract({
        address: CONTRACTS.aggregator,
        functionName: "parse_swap_intent",
        args: [text],
        value: 0n,
      });
      await client.waitForTransactionReceipt({ hash: tx, status: TransactionStatus.ACCEPTED });

      const res = await fetch(`/api/state?fresh=1${address ? `&address=${address}` : ""}`, { cache: "no-store" });
      const data: StateResp = await res.json();
      setState(data);

      let obj: typeof parsed = null;
      try { obj = data.lastIntent ? JSON.parse(data.lastIntent) : null; } catch { obj = null; }
      setParsed(obj);

      if (obj?.error) {
        setStatus({ msg: `Not understood as a swap: ${obj.error}`, kind: "err" });
      } else if (obj?.amount && obj.token_in === "tGEN" && obj.token_out === "tUSDC") {
        setAmountIn(obj.amount);
        setStatus({ msg: "Intent parsed on-chain and applied", kind: "ok" });
      } else if (obj?.amount) {
        setStatus({ msg: `Parsed ${obj.token_in} → ${obj.token_out}, but only tGEN → tUSDC is routable today`, kind: "err" });
      } else {
        setStatus({ msg: "Could not read the parsed result", kind: "err" });
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setStatus({ msg: `Parse failed: ${m.slice(0, 100)}`, kind: "err" });
    }
    setParsing(false);
  };

  /* ---- swap through the pool the contract chose ---- */
  const doSwap = async () => {
    if (!address || !bestPool || raw <= 0n) return;
    setBusy(true);
    try {
      const provider = await activeProvider();
      await ensureWalletAuthorized(address, provider);
      const client = getWriteClient(address, provider);
      const pool = bestPool as `0x${string}`;

      setStatus({ msg: "1/2 · sending tGEN to the pool…", kind: "" });
      const tx1 = await client.writeContract({
        address: CONTRACTS.tGEN, functionName: "transfer", args: [addr(pool), raw], value: 0n,
      });
      await client.waitForTransactionReceipt({ hash: tx1, status: TransactionStatus.ACCEPTED });

      setStatus({ msg: "2/2 · swapping via the chosen route…", kind: "" });
      const tx2 = await client.writeContract({
        address: pool, functionName: "swap_a_for_b", args: [raw, 0, addr(address)], value: 0n,
      });
      await client.waitForTransactionReceipt({ hash: tx2, status: TransactionStatus.ACCEPTED });

      setStatus({ msg: `Swapped for ${fmt(bestOut)} tUSDC via ${bestLabel ?? "the best pool"}`, kind: "ok" });
      setAmountIn("");
      setQuote(null);
      await refresh(true);
      setTimeout(() => { refresh(true); }, 4000);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setStatus({ msg: `Swap failed: ${m.slice(0, 100)}`, kind: "err" });
      console.error("swap:", e);
    }
    setBusy(false);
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
        address: CONTRACTS.faucet, functionName: "claim", args: [symbol], value: 0n,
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
  const canSwap = isConnected && hasAmount && !!bestPool && !insufficient && !busy && !quoting;

  return (
    <>
      {isConnected && (
        <div className="intent">
          <div className="intent-head">
            <span className="intent-title">Say it in plain English</span>
            <span className="intent-tag">parsed on-chain</span>
          </div>
          <div className="intent-row">
            <input
              className="intent-input"
              placeholder="swap 50 tGEN for USDC"
              value={intentText}
              onChange={(e) => setIntentText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !parsing) doParse(); }}
              disabled={parsing}
            />
            <button className="intent-btn" onClick={doParse} disabled={parsing || !intentText.trim()}>
              {parsing ? "Reading…" : "Parse"}
            </button>
          </div>
          {parsed && !parsed.error && (
            <div className="intent-out">
              <span className="intent-chip">{parsed.token_in}</span>
              <span className="intent-arrow">→</span>
              <span className="intent-chip">{parsed.token_out}</span>
              <span className="intent-amt">{parsed.amount}</span>
            </div>
          )}
          <p className="intent-note">
            An LLM extracts the intent; every validator independently judges the result before it is accepted.
          </p>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <span className="card-title">Swap</span>
          <span className="card-tag"><span className="dot" />live on studionet</span>
        </div>

        <div className="field">
          <div className="field-top">
            <span>You pay</span>
            <span>Balance: {fmt(balIn, 2)} tGEN</span>
          </div>
          <div className="field-row">
            <input
              className="amount-in"
              inputMode="decimal"
              placeholder="0"
              value={amountIn}
              onChange={(e) => setAmountIn(e.target.value.replace(/[^0-9.]/g, ""))}
            />
            <span className="token-pill"><span className="token-ico ico-gen">G</span>tGEN</span>
          </div>
        </div>

        <div className="arrow-wrap">
          <div className="arrow">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M8 3v10m0 0l-3.5-3.5M8 13l3.5-3.5" stroke="#8b5cf6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
        </div>

        <div className="field">
          <div className="field-top">
            <span>You receive</span>
            <span>Balance: {fmt(balOut, 2)} tUSDC</span>
          </div>
          <div className="field-row">
            <div className={`amount-out ${quoting ? "loading" : bestOut > 0n ? "" : "empty"}`}>
              {quoting ? "asking the aggregator…" : bestOut > 0n ? fmt(bestOut) : "0"}
            </div>
            <span className="token-pill"><span className="token-ico ico-usdc">$</span>tUSDC</span>
          </div>
        </div>

        {hasAmount && !quoting && quote && bestOut > 0n && (
          <div className="route">
            <div className="route-head">
              <span>Route chosen by <b>the aggregator contract</b></span>
              <span>on-chain</span>
            </div>
            {quote.pools.map((p) => {
              const out = big(p.out);
              const isWin = p.address.toLowerCase() === (bestPool ?? "").toLowerCase();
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
              {bestPool && (
                <span className="mono">{bestPool.slice(0, 6)}…{bestPool.slice(-4)}</span>
              )}
            </div>
          </div>
        )}

        {!isConnected ? (
          <div className="connect-hint">Connect a wallet to swap</div>
        ) : (
          <button className="btn" disabled={!canSwap} onClick={doSwap}>
            {busy ? status.msg || "Working…"
              : insufficient ? "Insufficient tGEN"
              : !hasAmount ? "Enter an amount"
              : quoting ? "Getting the best route…"
              : !bestPool ? "No route available"
              : "Swap"}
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

      {status.msg && !busy && <div className={`status ${status.kind}`}>{status.msg}</div>}
    </>
  );
}
