/*
 * REFERENCE EXTRACT — BuildVest private React frontend.
 * Shown for review only; NOT compiled in this repository. Lightly trimmed from
 * a larger file (surrounding page code omitted). § and INV/T-numbers refer to
 * internal design docs. Copyright (c) BuildVest. All rights reserved.
 */

// Extracted from src/lib/types/api.ts

 * Token state derived by the backend from persisted on-chain evidence
 * (confirmed `OnchainOperation` rows + the TGE record) — never from asset
 * lifecycle status alone. There is deliberately no `AUTHORITY_REVOKED`: no
 * revoke flow exists to derive it from (V2).
 */
export type MintState =
  | 'NOT_CREATED'
  | 'MINT_CREATED'
  | 'DISTRIBUTING'
  | 'TGE_COMPLETE'
  | 'FULLY_BURNT'
  /** Rent recovered at end of life — the mint account no longer exists. */
  | 'CLOSED';

/**
 * `GET /assets/:id/blockchain` → `record`.
 *
 * Fields are **required** (nullable where genuinely absent) rather than
 * optional. Optional fields are what let this tab render fabricated fallbacks
 * for months without a compiler error — see INV-13 §0.
 */
export interface BlockchainRecord {
  /** `null` until a real mint exists — the DB holds a `mint_…` placeholder. */
  mintAddress: string | null;
  tokenTicker: string | null;
  totalTokenSupply: string;
  tokensSold: string;
  network: string;
  /** "SPL Token-2022" — the actual standard. Never "Metaplex". */
  tokenStandard: string;
  assetStatus: string;
  mintState: MintState;
  /**
   * Set once the mint account has been closed (T6.1 rent recovery). The address
   * above stays — it is the historical record — but it no longer resolves
   * on-chain, so the durable artifact is the closing transaction below.
   */
  mintClosedAt: string | null;
  mintCloseSignature: string | null;
  tgeCompletedAt: string | null;
  totalTokensMinted: string;
  metadata: { name: string; symbol: string };
}

export interface BlockchainActivityEvent {
  id: number;
  type: string;
  signature: string | null;
  occurredAt: string;
}
