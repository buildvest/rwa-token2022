/**
 * Arc block-explorer links. The network comes from the wallet's Circle
 * `blockchain` id (not an env var), so a link always matches the chain the
 * wallet lives on. Anything other than mainnet `ARC` resolves to testnet —
 * never silently to mainnet. Same code as the BuildVest investor app
 * (`reference/circle/frontend/arc-explorer.ts`).
 */

function isArcMainnet(blockchain?: string | null): boolean {
  return (blockchain ?? '').trim().toUpperCase() === 'ARC';
}

function arcExplorerBase(blockchain?: string | null): string {
  return isArcMainnet(blockchain) ? 'https://explorer.arc.io' : 'https://explorer.testnet.arc.io';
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
