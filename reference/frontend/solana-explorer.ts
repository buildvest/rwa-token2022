/*
 * REFERENCE EXTRACT — BuildVest private React frontend (src/lib/utils).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (app config). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

/**
 * Cluster-aware Solana explorer links.
 *
 * The asset-detail tab previously built `explorer.solana.com/address/<mint>`
 * with **no cluster parameter**, so on devnet every link silently pointed at
 * mainnet and rendered "account not found" — an investor checking our proof
 * would conclude the token does not exist.
 *
 * `VITE_SOLANA_CLUSTER` already exists in `.env.example`.
 */

type Cluster = 'mainnet' | 'devnet' | 'testnet';

function cluster(): Cluster {
  const raw = (import.meta.env.VITE_SOLANA_CLUSTER ?? 'devnet')
    .toString()
    .trim()
    .toLowerCase();
  if (raw === 'mainnet' || raw === 'mainnet-beta') return 'mainnet';
  if (raw === 'testnet' || raw === 'test') return 'testnet';
  return 'devnet';
}

/** Solana Explorer takes `?cluster=devnet`; mainnet is the bare default. */
function explorerQuery(): string {
  const c = cluster();
  return c === 'mainnet' ? '' : `?cluster=${c === 'testnet' ? 'testnet' : 'devnet'}`;
}

export function solanaExplorerAddressUrl(address: string): string {
  return `https://explorer.solana.com/address/${address}${explorerQuery()}`;
}

export function solanaExplorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}${explorerQuery()}`;
}

/** Solscan uses the same `?cluster=` convention. */
export function solscanTokenUrl(address: string): string {
  return `https://solscan.io/token/${address}${explorerQuery()}`;
}

export function solanaClusterLabel(): string {
  const c = cluster();
  return c === 'mainnet' ? 'Mainnet' : c === 'testnet' ? 'Testnet' : 'Devnet';
}
