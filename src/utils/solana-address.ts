import { PublicKey } from '@solana/web3.js';

/**
 * True only for a REAL Solana public key (base58, 32 bytes). Filters out every
 * mock/seed convention in one place: `mint_${uuid}` (underscores aren't
 * base58), `ata_…`, and seed placeholders (decode to the wrong byte length).
 * Used so only on-chain-valid addresses ever reach the webhook watch set.
 */
export function isRealSolanaAddress(value: string): boolean {
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}
