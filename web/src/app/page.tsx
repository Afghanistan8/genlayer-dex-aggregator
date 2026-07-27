"use client";

import { ConnectButton } from "@rainbow-me/rainbowkit";
import SwapCard from "@/components/SwapCard";

export default function Home() {
  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <div className="brand-mark">GL</div>
          <div>
            <div className="brand-name">GenLayer DEX</div>
          </div>
          <span className="brand-sub">· aggregator</span>
        </div>
        <ConnectButton showBalance={false} chainStatus="icon" />
      </header>

      <main className="stage">
        <div className="stack">
          <SwapCard />
        </div>
      </main>

      <footer className="footer">
        Routes every swap across all registered pools · settled on GenLayer via Optimistic Democracy
      </footer>
    </div>
  );
}
