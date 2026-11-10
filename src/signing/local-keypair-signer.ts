import { Keypair } from '@solana/web3.js';
import {
  AuthoritySessionRequest,
  KeyRef,
  SigningPort,
  SolanaKeyPurpose,
} from './signing-port';

const PER_ASSET = new Set<SolanaKeyPurpose>([
  SolanaKeyPurpose.MINT_AUTHORITY,
  SolanaKeyPurpose.FREEZE_AUTHORITY,
  SolanaKeyPurpose.TREASURY,
  SolanaKeyPurpose.RESERVED_HOLDING,
]);

/**
 * **Devnet-only** in-memory signer with the same shape as the platform's
 * KMS-backed signing service.
 *
 * What it keeps from production: one key per (purpose, scope), idempotent
 * `ensureKey`, keypairs lent to a closure rather than returned, and authority
 * sessions scoped to one asset. What it deliberately lacks: encryption at
 * rest, zeroise-on-exit, the audit trail, and any persistence. Never point it
 * at mainnet.
 */
export class LocalKeypairSigner implements SigningPort {
  private readonly keys = new Map<number, Keypair>();
  private readonly index = new Map<string, number>();
  private nextId = 1;
  /** Session reasons, newest last — the stand-in for the audit log. */
  readonly sessionLog: AuthoritySessionRequest[] = [];

  /** Optionally seed the fee payer (e.g. a funded devnet keypair). */
  constructor(feePayer?: Keypair) {
    if (feePayer) this.register(this.slot(SolanaKeyPurpose.FEE_PAYER), feePayer);
  }

  ensureKey(
    purpose: SolanaKeyPurpose,
    scope: { userId?: number; assetId?: number } = {},
  ): Promise<KeyRef> {
    if (purpose === SolanaKeyPurpose.INVESTOR && scope.userId === undefined) {
      throw new Error('INVESTOR keys are scoped by userId');
    }
    if (PER_ASSET.has(purpose) && scope.assetId === undefined) {
      throw new Error(`${purpose} keys are scoped by assetId`);
    }
    const slot = this.slot(purpose, scope);
    const existing = this.index.get(slot);
    if (existing !== undefined) {
      return Promise.resolve(this.ref(existing));
    }
    return Promise.resolve(this.ref(this.register(slot, Keypair.generate())));
  }

  async withKeypair<T>(
    keyId: number,
    fn: (keypair: Keypair) => Promise<T>,
  ): Promise<T> {
    const keypair = this.keys.get(keyId);
    if (!keypair) throw new Error(`Unknown key id ${keyId}`);
    return fn(keypair);
  }

  async withAuthoritySession<T>(
    request: AuthoritySessionRequest,
    fn: (authorities: Map<SolanaKeyPurpose, Keypair>) => Promise<T>,
  ): Promise<T> {
    this.sessionLog.push(request);
    const authorities = new Map<SolanaKeyPurpose, Keypair>();
    for (const purpose of request.purposes) {
      const { id } = await this.ensureKey(purpose, { assetId: request.assetId });
      authorities.set(purpose, this.keys.get(id)!);
    }
    return fn(authorities);
  }

  private slot(
    purpose: SolanaKeyPurpose,
    scope: { userId?: number; assetId?: number } = {},
  ): string {
    return `${purpose}:${scope.userId ?? '-'}:${scope.assetId ?? '-'}`;
  }

  private register(slot: string, keypair: Keypair): number {
    const id = this.nextId++;
    this.keys.set(id, keypair);
    this.index.set(slot, id);
    return id;
  }

  private ref(id: number): KeyRef {
    return { id, publicKey: this.keys.get(id)!.publicKey.toBase58() };
  }
}
