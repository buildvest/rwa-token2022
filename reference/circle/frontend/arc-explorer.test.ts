/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-frontend: src/lib/utils).
 * Shown for review only; NOT compiled in this repository.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

import { describe, expect, it } from 'vitest';
import { arcExplorerAddressUrl, arcExplorerTxUrl, arcNetworkLabel } from './arc-explorer';

describe('arc explorer links', () => {
  it('uses the testnet explorer for ARC-TESTNET wallets', () => {
    expect(arcExplorerTxUrl('0xabc', 'ARC-TESTNET')).toBe('https://explorer.testnet.arc.io/tx/0xabc');
    expect(arcNetworkLabel('ARC-TESTNET')).toBe('Arc Testnet');
  });

  it('uses the mainnet explorer only for ARC', () => {
    expect(arcExplorerAddressUrl('0xdef', 'arc')).toBe('https://explorer.arc.io/address/0xdef');
    expect(arcNetworkLabel('ARC')).toBe('Arc');
  });

  it('defaults to testnet when the chain is unknown — never silently to mainnet', () => {
    expect(arcExplorerTxUrl('0xabc')).toContain('explorer.testnet.arc.io');
    expect(arcNetworkLabel(null)).toBe('Arc Testnet');
  });
});
