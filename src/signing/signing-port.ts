import type { Keypair } from '@solana/web3.js';

/**
 * Key roles on the token rail. One registry row per (purpose, scope).
 * See docs/ARCHITECTURE.md §Wallet architecture.
 */
export enum SolanaKeyPurpose {
  /** Global gas station: pays every fee and every rent deposit. */
  FEE_PAYER = 'FEE_PAYER',
  /** One per investor; owns that investor's ATAs across all assets. */
  INVESTOR = 'INVESTOR',
  /** Per asset; mint + metadata update + mint-close authority. */
  MINT_AUTHORITY = 'MINT_AUTHORITY',
  /** Per asset; thaw-on-provision and compliance freeze. */
  FREEZE_AUTHORITY = 'FREEZE_AUTHORITY',
  /** Per asset; empty by default (unsold supply is never minted). */
  TREASURY = 'TREASURY',
  /** Per asset; pre-minted, not-yet-claimed pre-allocations. */
  RESERVED_HOLDING = 'RESERVED_HOLDING',
}

export interface KeyRef {
  id: number;
  publicKey: string;
}

export interface AuthoritySessionRequest {
  assetId: number;
  purposes: SolanaKeyPurpose[];
  actorUserId: number;
  /** Written to the audit log in production. */
  reason: string;
}

/**
 * The seam between the token rail and key custody.
 *
 * In the private platform this is implemented by a KMS envelope-encryption
 * signing service (per-key data keys, decrypt-on-use, zeroise-on-exit,
 * audit-logged authority sessions). That implementation is intentionally
 * **not** part of this showcase. `LocalKeypairSigner` is a devnet-only
 * stand-in with the same shape.
 */
export interface SigningPort {
  /** Idempotently provision (or return) the key for a purpose + scope. */
  ensureKey(
    purpose: SolanaKeyPurpose,
    scope?: { userId?: number; assetId?: number },
  ): Promise<KeyRef>;

  /** Lend a decrypted keypair to `fn` for the duration of the call only. */
  withKeypair<T>(keyId: number, fn: (keypair: Keypair) => Promise<T>): Promise<T>;

  /**
   * Open one job-scoped session over an asset's Class-A authorities
   * (mint / freeze). Production writes a single audit row per session.
   */
  withAuthoritySession<T>(
    request: AuthoritySessionRequest,
    fn: (authorities: Map<SolanaKeyPurpose, Keypair>) => Promise<T>,
  ): Promise<T>;
}
