import {
  Commitment,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  AccountState,
  ExtensionType,
  LENGTH_SIZE,
  TOKEN_2022_PROGRAM_ID,
  TYPE_SIZE,
  TokenAccountNotFoundError,
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnCheckedInstruction,
  createCloseAccountInstruction,
  createFreezeAccountInstruction,
  createInitializeDefaultAccountStateInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMintCloseAuthorityInstruction,
  createInitializeMintInstruction,
  createMintToCheckedInstruction,
  createThawAccountInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMintLen,
} from '@solana/spl-token';
import {
  createInitializeInstruction,
  createUpdateFieldInstruction,
  pack,
} from '@solana/spl-token-metadata';
import {
  CreateAssetMintParams,
  SolanaProviderInterface,
  SolanaSigners,
} from './solana-provider.interface';
import { SigningPort, SolanaKeyPurpose } from './signing/signing-port';
import { Logger, SolanaProviderError, consoleLogger } from './errors';

export interface LiveSolanaProviderConfig {
  /** Explicit RPC URL wins (e.g. a keyed Helius endpoint from your env). */
  rpcUrl?: string;
  /** Used to pick the public endpoint when `rpcUrl` is absent. */
  network?: 'devnet' | 'mainnet-beta';
  commitment?: Commitment;
}

/**
 * Live Solana provider — the code that minted the devnet assets listed in the
 * README.
 *
 * Ported from the BuildVest NestJS backend. On-chain logic is unchanged; the
 * only edits are mechanical: NestJS DI/ConfigService → a plain config object,
 * the KMS-backed SigningService → the `SigningPort` interface, Nest exceptions
 * → `SolanaProviderError`, and dynamic imports → static imports.
 *
 * Production gate (platform policy): live mode stays off in production until
 * the custodial-key security review passes. Devnet use is fine.
 */
export class LiveSolanaProvider implements SolanaProviderInterface {
  private readonly connection: Connection;

  constructor(
    config: LiveSolanaProviderConfig = {},
    // Optional so read-only construction (reconciliation-only contexts, the
    // verify-mints script) needs no key custody; every WRITE that has to
    // provision keys requires it.
    private readonly signing?: SigningPort,
    private readonly logger: Logger = consoleLogger('LiveSolanaProvider'),
  ) {
    const network = config.network ?? 'devnet';
    const url = config.rpcUrl || `https://api.${network}.solana.com`;
    this.connection = new Connection(url, config.commitment ?? 'confirmed');
    this.logger.log(
      `Live Solana provider up (network=${network}, rpc=${url.replace(/api-key=.*/, 'api-key=***')})`,
    );
  }

  isLive(): boolean {
    return true;
  }

  /** Exposed for scripts that want to inspect raw account state. */
  getConnection(): Connection {
    return this.connection;
  }

  /**
   * Create the asset's Token-2022 mint (decimals 0) with the MVP extension
   * set: MetadataPointer + TokenMetadata (self-pointing),
   * DefaultAccountState(Frozen) — the on-chain KYC allowlist — and
   * MintCloseAuthority. Signers: fee payer (rent + fees), the ephemeral mint
   * account keypair (discarded after creation — the AUTHORITIES control the
   * mint, not the account key), and the per-asset mint authority via a
   * job-scoped, audit-logged authority session.
   */
  async createAssetMint(
    params: CreateAssetMintParams,
  ): Promise<{ mintAddress: string; signature: string }> {
    const signing = this.requireSigning('createAssetMint');
    const feePayerKey = await signing.ensureKey(SolanaKeyPurpose.FEE_PAYER);

    return signing.withAuthoritySession(
      {
        assetId: params.assetId,
        purposes: [SolanaKeyPurpose.MINT_AUTHORITY],
        actorUserId: params.actorUserId,
        reason: `create Token-2022 mint (${params.symbol})`,
      },
      (authorityKeys) =>
        signing.withKeypair(feePayerKey.id, async (feePayer) => {
          const mintAuthority = authorityKeys.get(
            SolanaKeyPurpose.MINT_AUTHORITY,
          );
          if (!mintAuthority) {
            throw new SolanaProviderError(
              'createAssetMint: authority session did not yield a mint authority',
            );
          }
          const mintKeypair = Keypair.generate();
          const mint = mintKeypair.publicKey;

          const extensions = [
            ExtensionType.MetadataPointer,
            ExtensionType.DefaultAccountState,
            ExtensionType.MintCloseAuthority,
          ];
          const mintLen = getMintLen(extensions);
          const additionalMetadata: [string, string][] = [
            ...(params.metadataSha256
              ? ([['sha256', params.metadataSha256]] as [string, string][])
              : []),
            ['assetId', String(params.assetId)],
          ];
          const metadataLen =
            TYPE_SIZE +
            LENGTH_SIZE +
            pack({
              mint,
              name: params.name,
              symbol: params.symbol,
              uri: params.metadataUri,
              additionalMetadata,
            }).length;
          const lamports =
            await this.connection.getMinimumBalanceForRentExemption(
              mintLen + metadataLen,
            );

          const tx = new Transaction().add(
            // Account sized for the fixed extensions; rent prefunds the
            // metadata TLV the initialize instruction reallocs into.
            SystemProgram.createAccount({
              fromPubkey: feePayer.publicKey,
              newAccountPubkey: mint,
              space: mintLen,
              lamports,
              programId: TOKEN_2022_PROGRAM_ID,
            }),
            // Extensions initialize BEFORE the mint itself (Token-2022 rule).
            createInitializeMetadataPointerInstruction(
              mint,
              mintAuthority.publicKey,
              mint, // self-pointing: metadata lives on the mint account
              TOKEN_2022_PROGRAM_ID,
            ),
            createInitializeDefaultAccountStateInstruction(
              mint,
              AccountState.Frozen, // every new token account starts frozen
              TOKEN_2022_PROGRAM_ID,
            ),
            createInitializeMintCloseAuthorityInstruction(
              mint,
              mintAuthority.publicKey,
              TOKEN_2022_PROGRAM_ID,
            ),
            createInitializeMintInstruction(
              mint,
              0, // decimals 0 — whole-unit security tokens
              mintAuthority.publicKey,
              new PublicKey(params.freezeAuthority), // its own per-asset key
              TOKEN_2022_PROGRAM_ID,
            ),
            createInitializeInstruction({
              programId: TOKEN_2022_PROGRAM_ID,
              metadata: mint,
              updateAuthority: mintAuthority.publicKey,
              mint,
              mintAuthority: mintAuthority.publicKey,
              name: params.name,
              symbol: params.symbol,
              uri: params.metadataUri,
            }),
            ...additionalMetadata.map(([field, value]) =>
              createUpdateFieldInstruction({
                programId: TOKEN_2022_PROGRAM_ID,
                metadata: mint,
                updateAuthority: mintAuthority.publicKey,
                field,
                value,
              }),
            ),
          );

          const signature = await sendAndConfirmTransaction(
            this.connection,
            tx,
            [feePayer, mintKeypair, mintAuthority],
            { commitment: 'confirmed' },
          );
          this.logger.log(
            `Created Token-2022 mint ${mint.toBase58()} for asset ${params.assetId} (${signature})`,
          );
          return { mintAddress: mint.toBase58(), signature };
        }),
    );
  }

  private requireSigning(op: string): SigningPort {
    if (!this.signing) {
      throw new SolanaProviderError(
        `${op} requires a SigningPort (live provider constructed read-only)`,
      );
    }
    return this.signing;
  }

  /**
   * Idempotent create + thaw of the owner's Token-2022 ATA. With
   * DefaultAccountState(Frozen) every new account starts frozen; only the
   * asset's freeze authority (in the caller's session) thaws accounts WE
   * provision — that thaw IS the on-chain KYC allowlist admission.
   */
  async ensureThawedAta(params: {
    mintAddress: string;
    ownerAddress: string;
    signers?: SolanaSigners;
  }): Promise<{ ataAddress: string; signature: string | null }> {
    const mint = new PublicKey(params.mintAddress);
    const owner = new PublicKey(params.ownerAddress);
    const ata = getAssociatedTokenAddressSync(
      mint,
      owner,
      false,
      TOKEN_2022_PROGRAM_ID,
    );

    let exists = false;
    let frozen = false;
    try {
      const account = await getAccount(
        this.connection,
        ata,
        'confirmed',
        TOKEN_2022_PROGRAM_ID,
      );
      exists = true;
      frozen = account.isFrozen;
    } catch (error) {
      if (!(error instanceof TokenAccountNotFoundError)) throw error;
    }
    if (exists && !frozen) {
      return { ataAddress: ata.toBase58(), signature: null }; // already usable
    }

    const signers = params.signers;
    if (!signers?.feePayer || !signers.freezeAuthority) {
      throw new SolanaProviderError(
        'ensureThawedAta needs fee payer + freeze authority signers (authority session)',
      );
    }
    const tx = new Transaction();
    if (!exists) {
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          signers.feePayer.publicKey,
          ata,
          owner,
          mint,
          TOKEN_2022_PROGRAM_ID,
        ),
      );
    }
    tx.add(
      createThawAccountInstruction(
        ata,
        mint,
        signers.freezeAuthority.publicKey,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.freezeAuthority],
      { commitment: 'confirmed' },
    );
    return { ataAddress: ata.toBase58(), signature };
  }

  /** Mint whole tokens (decimals 0, checked) to a thawed ATA. TGE-only by
   *  design: the fixed-supply model forbids any post-TGE mint. */
  async mintTo(params: {
    mintAddress: string;
    destinationAta: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.mintAuthority) {
      throw new SolanaProviderError(
        'mintTo needs fee payer + mint authority signers (authority session)',
      );
    }
    const tx = new Transaction().add(
      createMintToCheckedInstruction(
        new PublicKey(params.mintAddress),
        new PublicKey(params.destinationAta),
        signers.mintAuthority.publicKey,
        params.amount,
        0, // decimals-0 checked — a wrong-mint call fails loudly
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.mintAuthority],
      { commitment: 'confirmed' },
    );
    return { signature };
  }

  /** Platform-signed transferChecked between two thawed ATAs of the same
   *  mint (claim release from RESERVED_HOLDING; secondary-trade leg). */
  async transferTokens(params: {
    mintAddress: string;
    sourceAta: string;
    destinationAta: string;
    sourceOwner: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.sourceOwner) {
      throw new SolanaProviderError(
        'transferTokens needs fee payer + source-owner signers',
      );
    }
    if (signers.sourceOwner.publicKey.toBase58() !== params.sourceOwner) {
      throw new SolanaProviderError(
        'transferTokens: sourceOwner signer does not match the declared owner',
      );
    }
    const tx = new Transaction().add(
      createTransferCheckedInstruction(
        new PublicKey(params.sourceAta),
        new PublicKey(params.mintAddress),
        new PublicKey(params.destinationAta),
        signers.sourceOwner.publicKey,
        params.amount,
        0, // decimals-0 checked
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.sourceOwner],
      { commitment: 'confirmed' },
    );
    return { signature };
  }

  /** burnChecked from an ATA (pre-allocation expiry; redemption mop-up).
   *  Reduces on-chain supply — mirrored by the ledger's `burned` bucket. */
  async burnTokens(params: {
    mintAddress: string;
    sourceAta: string;
    sourceOwner: string;
    amount: bigint;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.sourceOwner) {
      throw new SolanaProviderError(
        'burnTokens needs fee payer + source-owner signers',
      );
    }
    const tx = new Transaction().add(
      createBurnCheckedInstruction(
        new PublicKey(params.sourceAta),
        new PublicKey(params.mintAddress),
        signers.sourceOwner.publicKey,
        params.amount,
        0,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.sourceOwner],
      { commitment: 'confirmed' },
    );
    return { signature };
  }

  /** Compliance freeze/thaw (per-asset freeze authority in the caller's
   *  session). Freeze is the on-chain belt under the app-layer trading gates:
   *  a frozen ATA can neither send nor receive. */
  async setAccountFrozen(params: {
    mintAddress: string;
    ataAddress: string;
    frozen: boolean;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.freezeAuthority) {
      throw new SolanaProviderError(
        'setAccountFrozen needs fee payer + freeze authority signers',
      );
    }
    const make = params.frozen
      ? createFreezeAccountInstruction
      : createThawAccountInstruction;
    const tx = new Transaction().add(
      make(
        new PublicKey(params.ataAddress),
        new PublicKey(params.mintAddress),
        signers.freezeAuthority.publicKey,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.freezeAuthority],
      { commitment: 'confirmed' },
    );
    return { signature };
  }

  // ── Rent recovery: closing accounts at end of life ─────────────────────────

  /**
   * Close zero-balance holder ATAs in ONE transaction, rent to `destination`.
   *
   * Each account is closed by its owner, so the batch carries one signature per
   * distinct owner plus the fee payer. That is what caps the batch size, not
   * the instruction count — see `utils/rent-batch.ts`.
   */
  async closeTokenAccounts(params: {
    mintAddress: string;
    accounts: { ataAddress: string; ownerAddress: string }[];
    destination: string;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.accountOwners?.length) {
      throw new SolanaProviderError(
        'closeTokenAccounts needs a fee payer + one owner keypair per account',
      );
    }
    if (signers.accountOwners.length !== params.accounts.length) {
      throw new SolanaProviderError(
        `closeTokenAccounts got ${signers.accountOwners.length} owner keypair(s) ` +
          `for ${params.accounts.length} account(s)`,
      );
    }
    if (params.accounts.length === 0) {
      throw new SolanaProviderError(
        'closeTokenAccounts called with an empty batch',
      );
    }

    const tx = new Transaction();
    params.accounts.forEach((account, i) => {
      const owner = signers.accountOwners![i];
      // Assert the positional match. Signing with the wrong key fails on-chain
      // with nothing that names which account was wrong.
      if (owner.publicKey.toBase58() !== account.ownerAddress) {
        throw new SolanaProviderError(
          `closeTokenAccounts owner mismatch at index ${i}: expected ` +
            `${account.ownerAddress}, got ${owner.publicKey.toBase58()}`,
        );
      }
      tx.add(
        createCloseAccountInstruction(
          new PublicKey(account.ataAddress),
          new PublicKey(params.destination),
          owner.publicKey,
          [],
          TOKEN_2022_PROGRAM_ID,
        ),
      );
    });

    // One holder can own several accounts in a batch; duplicate signers are
    // rejected by the RPC, so sign once per distinct key.
    const seen = new Set<string>([signers.feePayer.publicKey.toBase58()]);
    const owners = signers.accountOwners.filter((kp) => {
      const key = kp.publicKey.toBase58();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, ...owners],
      { commitment: 'confirmed' },
    );
    this.logger.log(
      `Closed ${params.accounts.length} token account(s) of mint ${params.mintAddress} → ${params.destination} (tx ${signature})`,
    );
    return { signature };
  }

  /**
   * Close the mint. Token-2022 uses the same `closeAccount` instruction for a
   * mint as for a token account — the authority slot takes the
   * **MintCloseAuthority**, which `createAssetMint` set to the asset's mint
   * authority. The program refuses unless supply is 0.
   */
  async closeMint(params: {
    mintAddress: string;
    destination: string;
    signers?: SolanaSigners;
  }): Promise<{ signature: string }> {
    const signers = params.signers;
    if (!signers?.feePayer || !signers.mintAuthority) {
      throw new SolanaProviderError(
        'closeMint needs fee payer + mint authority (the close authority) signers',
      );
    }
    const tx = new Transaction().add(
      createCloseAccountInstruction(
        new PublicKey(params.mintAddress),
        new PublicKey(params.destination),
        signers.mintAuthority.publicKey,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [signers.feePayer, signers.mintAuthority],
      { commitment: 'confirmed' },
    );
    this.logger.log(
      `Closed mint ${params.mintAddress} → ${params.destination} (tx ${signature})`,
    );
    return { signature };
  }

  /** Re-fetch a tx by signature (webhook payloads are hints) + fee. */
  async getTransactionMeta(signature: string): Promise<{
    exists: boolean;
    feeLamports: bigint | null;
    failed: boolean;
  }> {
    const tx = await this.connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) return { exists: false, feeLamports: null, failed: false };
    return {
      exists: true,
      feeLamports: tx.meta ? BigInt(tx.meta.fee) : null,
      failed: tx.meta?.err != null,
    };
  }

  // ── Reads (reconciliation) ─────────────────────────────────────────────────

  async getMintSupply(mintAddress: string): Promise<bigint> {
    const supply = await this.connection.getTokenSupply(
      new PublicKey(mintAddress),
    );
    return BigInt(supply.value.amount);
  }

  async getTokenBalance(ataAddress: string): Promise<bigint> {
    const bal = await this.connection.getTokenAccountBalance(
      new PublicKey(ataAddress),
    );
    return BigInt(bal.value.amount);
  }

  /** Lamports, or null when the account does not exist (already closed). */
  async getAccountLamports(address: string): Promise<number | null> {
    const info = await this.connection.getAccountInfo(new PublicKey(address));
    return info ? info.lamports : null;
  }

  async getBalanceSol(address: string): Promise<number> {
    const lamports = await this.connection.getBalance(new PublicKey(address));
    return lamports / LAMPORTS_PER_SOL;
  }

  async transferSol(
    feePayer: Keypair,
    toAddress: string,
    lamports: number,
  ): Promise<string> {
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: feePayer.publicKey,
        toPubkey: new PublicKey(toAddress),
        lamports,
      }),
    );
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [feePayer],
      { commitment: 'confirmed' },
    );
    this.logger.log(
      `Gas-station drip: ${lamports} lamports → ${toAddress} (tx ${signature})`,
    );
    return signature;
  }
}
