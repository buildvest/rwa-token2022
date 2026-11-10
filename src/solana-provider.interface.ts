/**
 * Solana asset-token rail — the provider contract.
 *
 * Extracted from the BuildVest backend (`src/modules/tokenization/interfaces`)
 * with only the NestJS DI token removed. See docs/ARCHITECTURE.md.
 *
 * Every method maps to one `OnchainOperation` type in the platform's outbox;
 * implementations must be idempotent at the call site (the outbox's unique
 * idempotencyKey + a balance/signature check guard re-submission). Amounts are
 * whole token units (BigInt — all BuildVest mints are decimals-0 Token-2022).
 * Cash NEVER moves through this interface: the platform's ledger and payment
 * rails own cash; this rail owns tokens only.
 */
import type { Keypair } from '@solana/web3.js';

/**
 * Decrypted signers passed INTO provider write methods by the orchestrating
 * service. In production the TGE service opens ONE job-scoped, audit-logged
 * authority session per run and drives the whole batch inside it, instead of
 * one KMS unwrap + audit row per instruction. Keypairs never leave the calling
 * closure; the mock ignores this entirely.
 */
export interface SolanaSigners {
  feePayer: Keypair;
  /** Required by mintTo / closeMint (Class A). */
  mintAuthority?: Keypair;
  /** Required by ensureThawedAta when the ATA must be created/thawed (Class A). */
  freezeAuthority?: Keypair;
  /** Required by transferTokens/burnTokens: the SOURCE ATA's owner
   *  (RESERVED_HOLDING for claim releases/expiry burns, INVESTOR for trades). */
  sourceOwner?: Keypair;
  /**
   * Required by closeTokenAccounts: the owner keypair for EACH account in the
   * batch, **positionally matched** to `accounts`. The live provider asserts
   * the match rather than trusting it — a mis-ordered batch would otherwise
   * fail as an opaque on-chain signature error with nothing naming the culprit.
   */
  accountOwners?: Keypair[];
}

export interface CreateAssetMintParams {
  assetId: number;
  /** On-chain token name (asset title, truncated per metadata limits). */
  name: string;
  /** Ticker (falls back to `BVT{assetId}` in the platform). */
  symbol: string;
  /** Off-chain metadata JSON URI — pointer + hash on-chain only. */
  metadataUri: string;
  /** sha256 of the metadata JSON, written on-chain as an additional metadata
   *  field so drift between off-chain storage and chain is detectable. */
  metadataSha256?: string;
  /** base58 mint-authority public key (per asset). */
  mintAuthority: string;
  /** base58 freeze-authority public key (per asset, separate key). */
  freezeAuthority: string;
  /** Admin who triggered the mint (audit row on the authority session).
   *  Ignored by the mock. */
  actorUserId: number;
}

export interface SolanaProviderInterface {
  /** True only for the live provider — lets callers branch mock-only
   *  behaviour without re-reading config. */
  isLive(): boolean;

  /**
   * Create the asset's Token-2022 mint (decimals 0) with the MVP extension
   * set: MetadataPointer+TokenMetadata, DefaultAccountState(Frozen),
   * MintCloseAuthority.
   */
  createAssetMint(
    params: CreateAssetMintParams,
  ): Promise<{ mintAddress: string; signature: string }>;

  /**
   * Ensure the owner's ATA for a mint exists AND is thawed.
   * DefaultAccountState(Frozen) means every new account starts frozen; only
   * our freeze authority thaws accounts we provision — the on-chain allowlist.
   * Idempotent: returns the existing ATA if already created/thawed.
   */
  ensureThawedAta(params: {
    mintAddress: string;
    ownerAddress: string;
    /** Live: required when creation/thaw may be needed (fee payer + freeze
     *  authority). Mock ignores. */
    signers?: SolanaSigners;
  }): Promise<{ ataAddress: string; signature: string | null }>;

  /** Mint `amount` tokens to an ATA (TGE distributions ONLY — the
   *  fixed-supply model forbids any post-TGE mint). */
  mintTo(params: {
    mintAddress: string;
    destinationAta: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /** Platform-signed transfer between two ATAs of the same mint
   *  (secondary-trade leg; pre-allocation claim release). */
  transferTokens(params: {
    mintAddress: string;
    sourceAta: string;
    destinationAta: string;
    /** base58 public key of the source ATA's owner. */
    sourceOwner: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /** Burn from an ATA (pre-allocation expiry; redemption mop-up). */
  burnTokens(params: {
    mintAddress: string;
    sourceAta: string;
    sourceOwner: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /** Compliance freeze / thaw of a specific ATA. */
  setAccountFrozen(params: {
    mintAddress: string;
    ataAddress: string;
    frozen: boolean;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /** Verify a tx by signature (webhook payloads are HINTS: Helius doesn't
   *  sign, so always re-fetch before acting) + fee metering. */
  getTransactionMeta(signature: string): Promise<{
    exists: boolean;
    feeLamports: bigint | null;
    failed: boolean;
  }>;

  /** Reconciliation reads — background only, never on the request path
   *  (Postgres is canonical for app reads). */
  getMintSupply(mintAddress: string): Promise<bigint>;
  getTokenBalance(ataAddress: string): Promise<bigint>;

  /**
   * Rent recovery — close zero-balance holder ATAs, refunding each account's
   * rent-exempt deposit to `destination`. **Batched**: see
   * `utils/rent-batch.ts` for the measured transaction-size limit.
   */
  closeTokenAccounts(params: {
    mintAddress: string;
    accounts: { ataAddress: string; ownerAddress: string }[];
    /** base58 address the recovered lamports go to (the fee payer — it paid). */
    destination: string;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /**
   * Rent recovery — close the mint account itself. Only possible because
   * `createAssetMint` initialises every mint with **MintCloseAuthority**; a
   * mint created without it can never be closed. Supply must be 0.
   */
  closeMint(params: {
    mintAddress: string;
    destination: string;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }>;

  /** Lamport balance of any account, or **null when it does not exist**. */
  getAccountLamports(address: string): Promise<number | null>;

  /** SOL balance of any platform address (fee-payer low-balance alert). */
  getBalanceSol(address: string): Promise<number>;

  /** Gas-station drip: native SOL from the fee payer (never customer funds). */
  transferSol(
    feePayer: Keypair,
    toAddress: string,
    lamports: number,
  ): Promise<string>;
}
