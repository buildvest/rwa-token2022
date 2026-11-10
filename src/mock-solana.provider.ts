import { randomUUID } from 'crypto';
import type { Keypair } from '@solana/web3.js';
import {
  CreateAssetMintParams,
  SolanaProviderInterface,
} from './solana-provider.interface';
import { Logger, silentLogger } from './errors';

/**
 * Mock Solana provider — the platform default whenever live Solana is off.
 * Keeps CI and every flag-off environment green with zero network access:
 * recognisable mock addresses/signatures, instant success, and an in-memory
 * balance map so mint → transfer → burn sequences stay self-consistent within
 * a process (the tests in /test assert on this).
 *
 * `mint_${uuid}` addresses are deliberately not valid base58, so
 * `isRealSolanaAddress` can never mistake mock data for chain data.
 */
/** Devnet-measured rent for a Token-2022 mint carrying our extension set. */
export const MOCK_MINT_RENT_LAMPORTS = 4_906_800;
/** Devnet-measured rent for a Token-2022 associated token account. */
export const MOCK_ATA_RENT_LAMPORTS = 2_074_080;

export class MockSolanaProvider implements SolanaProviderInterface {
  /** ataAddress → balance (whole token units). */
  private readonly balances = new Map<string, bigint>();
  /** mintAddress → total supply. */
  private readonly supplies = new Map<string, bigint>();
  /** ataAddress → frozen flag. */
  private readonly frozen = new Map<string, boolean>();
  /** address → rent-exempt lamports, deleted on close. */
  private readonly lamports = new Map<string, number>();

  constructor(private readonly logger: Logger = silentLogger) {}

  isLive(): boolean {
    return false;
  }

  createAssetMint(
    params: CreateAssetMintParams,
  ): Promise<{ mintAddress: string; signature: string }> {
    const mintAddress = `mint_${randomUUID()}`;
    this.supplies.set(mintAddress, 0n);
    this.lamports.set(mintAddress, MOCK_MINT_RENT_LAMPORTS);
    this.logger.log(
      `[MOCK] created mint ${mintAddress} for asset ${params.assetId} (${params.symbol})`,
    );
    return Promise.resolve({ mintAddress, signature: this.mockSignature() });
  }

  ensureThawedAta(params: {
    mintAddress: string;
    ownerAddress: string;
  }): Promise<{ ataAddress: string; signature: string | null }> {
    // Deterministic per (mint, owner) so repeat calls are idempotent, like a
    // real ATA derivation.
    const ataAddress = `ata_${params.mintAddress}_${params.ownerAddress}`;
    const existed = this.balances.has(ataAddress);
    if (!existed) {
      this.balances.set(ataAddress, 0n);
      this.lamports.set(ataAddress, MOCK_ATA_RENT_LAMPORTS);
    }
    this.frozen.set(ataAddress, false);
    return Promise.resolve({
      ataAddress,
      signature: existed ? null : this.mockSignature(),
    });
  }

  mintTo(params: {
    mintAddress: string;
    destinationAta: string;
    amount: bigint;
  }): Promise<{ signature: string }> {
    this.supplies.set(
      params.mintAddress,
      (this.supplies.get(params.mintAddress) ?? 0n) + params.amount,
    );
    this.balances.set(
      params.destinationAta,
      (this.balances.get(params.destinationAta) ?? 0n) + params.amount,
    );
    return Promise.resolve({ signature: this.mockSignature() });
  }

  transferTokens(params: {
    mintAddress: string;
    sourceAta: string;
    destinationAta: string;
    sourceOwner: string;
    amount: bigint;
  }): Promise<{ signature: string }> {
    if (this.frozen.get(params.sourceAta)) {
      return Promise.reject(
        new Error(`[MOCK] source account ${params.sourceAta} is frozen`),
      );
    }
    const from = this.balances.get(params.sourceAta) ?? 0n;
    if (from < params.amount) {
      return Promise.reject(
        new Error(
          `[MOCK] insufficient balance in ${params.sourceAta}: ${from} < ${params.amount}`,
        ),
      );
    }
    this.balances.set(params.sourceAta, from - params.amount);
    this.balances.set(
      params.destinationAta,
      (this.balances.get(params.destinationAta) ?? 0n) + params.amount,
    );
    return Promise.resolve({ signature: this.mockSignature() });
  }

  burnTokens(params: {
    mintAddress: string;
    sourceAta: string;
    sourceOwner: string;
    amount: bigint;
  }): Promise<{ signature: string }> {
    const from = this.balances.get(params.sourceAta) ?? 0n;
    if (from < params.amount) {
      return Promise.reject(
        new Error(
          `[MOCK] insufficient balance to burn in ${params.sourceAta}: ${from} < ${params.amount}`,
        ),
      );
    }
    this.balances.set(params.sourceAta, from - params.amount);
    this.supplies.set(
      params.mintAddress,
      (this.supplies.get(params.mintAddress) ?? 0n) - params.amount,
    );
    return Promise.resolve({ signature: this.mockSignature() });
  }

  setAccountFrozen(params: {
    mintAddress: string;
    ataAddress: string;
    frozen: boolean;
  }): Promise<{ signature: string }> {
    this.frozen.set(params.ataAddress, params.frozen);
    return Promise.resolve({ signature: this.mockSignature() });
  }

  closeTokenAccounts(params: {
    mintAddress: string;
    accounts: { ataAddress: string; ownerAddress: string }[];
    destination: string;
  }): Promise<{ signature: string }> {
    for (const { ataAddress } of params.accounts) {
      if ((this.balances.get(ataAddress) ?? 0n) > 0n) {
        return Promise.reject(
          new Error(`[MOCK] cannot close ${ataAddress}: balance is not zero`),
        );
      }
      this.balances.delete(ataAddress);
      this.frozen.delete(ataAddress);
      this.lamports.delete(ataAddress);
    }
    return Promise.resolve({ signature: this.mockSignature() });
  }

  closeMint(params: {
    mintAddress: string;
    destination: string;
  }): Promise<{ signature: string }> {
    if ((this.supplies.get(params.mintAddress) ?? 0n) > 0n) {
      return Promise.reject(
        new Error(`[MOCK] cannot close mint ${params.mintAddress}: supply > 0`),
      );
    }
    this.supplies.delete(params.mintAddress);
    this.lamports.delete(params.mintAddress);
    return Promise.resolve({ signature: this.mockSignature() });
  }

  /** null once closed — same signal the live provider gives. */
  getAccountLamports(address: string): Promise<number | null> {
    return Promise.resolve(this.lamports.get(address) ?? null);
  }

  getMintSupply(mintAddress: string): Promise<bigint> {
    return Promise.resolve(this.supplies.get(mintAddress) ?? 0n);
  }

  getTokenBalance(ataAddress: string): Promise<bigint> {
    return Promise.resolve(this.balances.get(ataAddress) ?? 0n);
  }

  getBalanceSol(_address: string): Promise<number> {
    return Promise.resolve(100); // mock platform wallets are always funded
  }

  transferSol(
    _feePayer: Keypair,
    toAddress: string,
    lamports: number,
  ): Promise<string> {
    this.logger.log(`[MOCK] gas-station drip: ${lamports} lamports → ${toAddress}`);
    return Promise.resolve(`mock-prefund-${Date.now()}`);
  }

  getTransactionMeta(
    signature: string,
  ): Promise<{ exists: boolean; feeLamports: bigint | null; failed: boolean }> {
    // Mock signatures "exist" if they look like ours; fee is a plausible 5000.
    return Promise.resolve({
      exists: signature.startsWith('mocksig_'),
      feeLamports: 5000n,
      failed: false,
    });
  }

  private mockSignature(): string {
    return `mocksig_${randomUUID().replace(/-/g, '')}`;
  }
}
