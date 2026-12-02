/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-frontend: src/lib/utils).
 * Shown for review only; NOT compiled in this repository.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

/**
 * Arc block-explorer links (Blockscout). The network comes from the wallet's
 * Circle `blockchain` id rather than an env var, so a link always matches the
 * chain the wallet actually lives on. Anything other than mainnet `ARC`
 * resolves to testnet.
 */

function isArcMainnet(blockchain?: string | null): boolean {
  return (blockchain ?? '').trim().toUpperCase() === 'ARC';
}

function arcExplorerBase(blockchain?: string | null): string {
  return isArcMainnet(blockchain)
    ? 'https://explorer.arc.io'
    : 'https://explorer.testnet.arc.io';
}

export function arcExplorerTxUrl(txHash: string, blockchain?: string | null): string {
  return `${arcExplorerBase(blockchain)}/tx/${txHash}`;
}

export function arcExplorerAddressUrl(address: string, blockchain?: string | null): string {
  return `${arcExplorerBase(blockchain)}/address/${address}`;
}

export function arcNetworkLabel(blockchain?: string | null): string {
  return isArcMainnet(blockchain) ? 'Arc' : 'Arc Testnet';
}
