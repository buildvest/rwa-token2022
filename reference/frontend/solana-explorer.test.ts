/*
 * REFERENCE EXTRACT — BuildVest private React frontend (src/lib/utils).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (app config). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { describe, expect, it, vi, afterEach } from 'vitest';

/**
 * INV-13 §E. The asset-detail tab built explorer links with **no cluster
 * parameter**, so on devnet every "verify this yourself" link pointed at
 * mainnet and rendered "account not found" — the worst possible outcome for a
 * link whose entire purpose is proving the token is real.
 */
const MINT = '7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2';

async function load(cluster?: string) {
  vi.resetModules();
  vi.stubEnv('VITE_SOLANA_CLUSTER', cluster ?? '');
  return import('./solana-explorer');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('solana explorer links', () => {
  it('appends ?cluster=devnet on devnet', async () => {
    const m = await load('devnet');
    expect(m.solanaExplorerAddressUrl(MINT)).toContain('?cluster=devnet');
    expect(m.solscanTokenUrl(MINT)).toContain('?cluster=devnet');
    expect(m.solanaExplorerTxUrl('sig123')).toContain('?cluster=devnet');
  });

  it('omits the cluster param on mainnet (mainnet is the bare default)', async () => {
    const m = await load('mainnet');
    expect(m.solanaExplorerAddressUrl(MINT)).not.toContain('cluster=');
    expect(m.solscanTokenUrl(MINT)).not.toContain('cluster=');
  });

  it('treats mainnet-beta as mainnet', async () => {
    const m = await load('mainnet-beta');
    expect(m.solanaExplorerAddressUrl(MINT)).not.toContain('cluster=');
    expect(m.solanaClusterLabel()).toBe('Mainnet');
  });

  it('defaults to devnet when unset — never silently to mainnet', async () => {
    const m = await load('');
    expect(m.solanaExplorerAddressUrl(MINT)).toContain('?cluster=devnet');
    expect(m.solanaClusterLabel()).toBe('Devnet');
  });

  it('points Solscan at /token/ and Explorer at /address/', async () => {
    const m = await load('devnet');
    expect(m.solscanTokenUrl(MINT)).toContain(`solscan.io/token/${MINT}`);
    expect(m.solanaExplorerAddressUrl(MINT)).toContain(
      `explorer.solana.com/address/${MINT}`,
    );
  });
});
