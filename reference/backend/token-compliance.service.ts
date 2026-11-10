/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AssetStatus,
  OnchainOpStatus,
  OnchainOpType,
  SolanaKeyPurpose,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import type { Keypair } from '@solana/web3.js';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditLogService } from '@/modules/audit-log/audit-log.service';
import {
  SOLANA_PROVIDER,
  SolanaProviderInterface,
} from './interfaces/solana-provider.interface';
import { SigningService } from './signing/signing.service';
import { SupplyLedgerService } from './supply-ledger.service';
import { isRealSolanaAddress } from './solana-address.util';

/**
 * SUPERADMIN compliance operations (T5.5g, spec §K): targeted freeze/thaw of a
 * holder's ATA (the on-chain belt under `secondaryTradingSuspendedAt`) and the
 * redemption-scoped burn hook for T6.1. Everything is audit-logged and rides
 * the OnchainOperation outbox. Off-chain policy stays primary — these are
 * enforcement belts, never the only control.
 */
/**
 * Accounts per close transaction — **measured on devnet, not estimated**.
 *
 * Each account costs a fixed 135 bytes of a 1232-byte transaction: 32 for the
 * ATA, 32 for its owner's public key, 64 for that owner's signature, and ~7 for
 * the instruction itself, on top of ~166 bytes of message overhead. So
 * `(1232 - 166) / 135 = 7`, and devnet agrees exactly — 7 accounts serialise to
 * 1111 bytes and land; 8 come to **1246 > 1232** and are refused outright.
 *
 * The API's original cap of 10 (1516 bytes) could never have worked. It was
 * never hit because the default is 6.
 *
 * Anything that adds bytes to these transactions — a compute-budget/priority-fee
 * instruction is the likely one — costs headroom here. The default keeps one
 * account of margin for exactly that.
 */
const MAX_CLOSE_BATCH = 7;
const DEFAULT_CLOSE_BATCH = 6;

/**
 * RPC failures worth retrying. Deliberately narrow: a chain-level refusal is an
 * answer, and retrying it just spends fees to hear the same thing again.
 */
const TRANSIENT_SEND_ERROR =
  /blockhash not found|block height exceeded|429|too many requests|timed? ?out|socket hang up|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|503|502|service unavailable|failed to (get|fetch) (recent blockhash|info about account)|fetch failed|network error|node is behind|unable to verify the first certificate|certificate|EPROTO|ECONNREFUSED/i;

@Injectable()
export class TokenComplianceService {
  private readonly logger = new Logger(TokenComplianceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly signingService: SigningService,
    private readonly supplyLedgerService: SupplyLedgerService,
    private readonly auditLogService: AuditLogService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  /** Freeze (frozen=true) or thaw a holder's ATA for one asset. */
  async setHolderFrozen(params: {
    assetId: number;
    ownerUserId: number;
    frozen: boolean;
    actorUserId: number;
    reason: string;
  }): Promise<{ ataAddress: string; signature: string }> {
    const { mintAddress, ata } = await this.resolveHolderAta(
      params.assetId,
      params.ownerUserId,
    );
    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );
    const action = params.frozen ? OnchainOpType.FREEZE : OnchainOpType.THAW;

    const { signature } = await this.signingService.withAuthoritySession(
      {
        assetId: params.assetId,
        purposes: [SolanaKeyPurpose.FREEZE_AUTHORITY],
        actorUserId: params.actorUserId,
        reason: `${params.frozen ? 'freeze' : 'thaw'} holder ${params.ownerUserId}: ${params.reason}`,
      },
      (authorities) =>
        this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
          this.solanaProvider.setAccountFrozen({
            mintAddress,
            ataAddress: ata,
            frozen: params.frozen,
            signers: {
              feePayer,
              freezeAuthority: authorities.get(
                SolanaKeyPurpose.FREEZE_AUTHORITY,
              ),
            },
          }),
        ),
    );
    await this.prisma.onchainOperation.create({
      data: {
        type: action,
        status: OnchainOpStatus.CONFIRMED,
        idempotencyKey: `${action.toLowerCase()}_${params.assetId}_u${params.ownerUserId}_${randomUUID()}`,
        assetId: params.assetId,
        userId: params.ownerUserId,
        payload: { ataAddress: ata, mintAddress, reason: params.reason },
        signature,
        confirmedAt: new Date(),
      },
    });
    await this.auditLogService.create({
      userId: params.actorUserId,
      action: params.frozen
        ? 'TOKENIZATION:FREEZE_HOLDER'
        : 'TOKENIZATION:THAW_HOLDER',
      entityType: 'USER',
      entityId: params.ownerUserId,
      details: {
        assetId: params.assetId,
        ataAddress: ata,
        signature,
        reason: params.reason,
      },
    });
    return { ataAddress: ata, signature };
  }

  /**
   * Redemption-scoped burn from a holder's ATA (T6.1 hook — spec §B.10:
   * payouts settle FIRST, then the mop-up burn; a failed burn parks and only
   * blocks the final REDEEMED flip, never a paid investor). Owner + fee payer
   * sign (we custody the holder key); ledger `issued → burned`; TokenHolding
   * decremented.
   */
  async burnFromHolder(params: {
    assetId: number;
    ownerUserId: number;
    amount: bigint;
    actorUserId: number;
    reason: string;
  }): Promise<{ signature: string }> {
    const { mintAddress, ata, ownerKeyId, ownerPublicKey } =
      await this.resolveHolderAta(params.assetId, params.ownerUserId);
    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );
    const idempotencyKey = `redemption_burn_${params.assetId}_u${params.ownerUserId}_${randomUUID()}`;

    const { signature } = await this.signingService.withKeypair(
      feePayerKey.id,
      (feePayer) =>
        this.signingService.withKeypair(ownerKeyId, (owner) =>
          this.solanaProvider.burnTokens({
            mintAddress,
            sourceAta: ata,
            sourceOwner: ownerPublicKey,
            amount: params.amount,
            signers: { feePayer, sourceOwner: owner },
          }),
        ),
    );
    await this.prisma.onchainOperation.create({
      data: {
        type: OnchainOpType.BURN,
        status: OnchainOpStatus.CONFIRMED,
        idempotencyKey,
        assetId: params.assetId,
        userId: params.ownerUserId,
        payload: {
          amount: params.amount.toString(),
          mintAddress,
          sourceAta: ata,
          reason: params.reason,
        },
        signature,
        confirmedAt: new Date(),
      },
    });
    await this.supplyLedgerService.recordMove({
      assetId: params.assetId,
      from: 'issued',
      to: 'burned',
      tokens: params.amount,
      reference: idempotencyKey,
      metaData: { ownerUserId: params.ownerUserId, reason: params.reason },
    });
    await this.prisma.tokenHolding.update({
      where: {
        investorId_assetId: {
          investorId: params.ownerUserId,
          assetId: params.assetId,
        },
      },
      data: { tokens: { decrement: params.amount } },
    });
    await this.auditLogService.create({
      userId: params.actorUserId,
      action: 'TOKENIZATION:REDEMPTION_BURN',
      entityType: 'USER',
      entityId: params.ownerUserId,
      details: {
        assetId: params.assetId,
        tokens: params.amount.toString(),
        signature,
        reason: params.reason,
      },
    });
    this.logger.log(
      `Burned ${params.amount} of asset ${params.assetId} from holder ${params.ownerUserId} (${params.reason})`,
    );
    return { signature };
  }

  /**
   * Redemption token mop-up (T6.1 / spec §B.10 §L): burn EVERY holder's tokens
   * for the asset once payouts have settled, then the caller flips REDEEMED.
   *
   * Idempotent **by construction**: it burns each holding's full current balance
   * to zero and only enumerates `tokens > 0`, so a retry after a partial run (a
   * later holder failed) re-burns nothing already burned — it just finishes the
   * remainder. On any holder failure it throws so the caller **parks** (never
   * marks the asset REDEEMED); already-paid investors and already-burned holders
   * are untouched. Reserved/unclaimed pre-allocations are already burned upstream
   * at claim-expiry (T5.5e issuance), so only investor `TokenHolding`s remain.
   */
  async redemptionMopUp(params: {
    assetId: number;
    actorUserId: number;
    reason: string;
  }): Promise<{
    burned: { ownerUserId: number; tokens: string; signature: string }[];
    totalBurned: string;
  }> {
    const holdings = await this.prisma.tokenHolding.findMany({
      where: { assetId: params.assetId, tokens: { gt: BigInt(0) } },
      select: { investorId: true, tokens: true },
      orderBy: { investorId: 'asc' },
    });

    const burned: { ownerUserId: number; tokens: string; signature: string }[] =
      [];
    let total = BigInt(0);
    for (const h of holdings) {
      const { signature } = await this.burnFromHolder({
        assetId: params.assetId,
        ownerUserId: h.investorId,
        amount: h.tokens,
        actorUserId: params.actorUserId,
        reason: params.reason,
      });
      burned.push({
        ownerUserId: h.investorId,
        tokens: h.tokens.toString(),
        signature,
      });
      total += h.tokens;
    }

    this.logger.log(
      `Redemption mop-up for asset ${params.assetId}: burned ${total} across ${burned.length} holder(s)`,
    );
    return { burned, totalBurned: total.toString() };
  }

  // ── T6.1 rent recovery (docs/TOKEN_RENT_RECOVERY.md) ───────────────────────

  /**
   * Reclaim the platform's rent-exempt SOL deposits after an asset's end of
   * life: close every holder ATA, then the mint, refunding both to the
   * FEE_PAYER that funded them.
   *
   * **This is platform gas money, not customer money.** No investor balance,
   * escrow position or ledger entry is touched — Blnk is not involved at any
   * point. What comes back is the ~0.00207 SOL Solana charges to keep each
   * token account alive and the ~0.0049 SOL for the mint, which is dead weight
   * once the asset is redeemed and every token burnt.
   *
   * **Irreversible**, and deliberately not automatic: a closed account cannot
   * be reopened at the same address, so this is an admin decision rather than a
   * side effect of `redeemAsset`.
   *
   * **Idempotent and resumable.** Every account is checked on-chain before it
   * is touched, and an account that no longer exists is reported as already
   * recovered rather than retried — so a run that dies halfway can simply be
   * re-run, and a second run over a finished asset recovers 0 and changes
   * nothing.
   *
   * Order matters: ATAs first, then the mint.
   */
  async recoverRent(params: {
    assetId: number;
    actorUserId: number;
    reason: string;
    /** Accounts closed per transaction, 1–7. See MAX_CLOSE_BATCH. */
    batchSize?: number;
  }): Promise<{
    mintAddress: string;
    destination: string;
    ataClosed: number;
    ataSkipped: {
      /** null for a platform account (the per-asset RESERVED_HOLDING wallet). */
      ownerUserId: number | null;
      ataAddress: string;
      reason: string;
    }[];
    mintClosed: boolean;
    mintSkippedReason: string | null;
    lamportsRecovered: string;
    solRecovered: number;
    signatures: string[];
  }> {
    const { assetId, actorUserId } = params;
    const batchSize = Math.max(
      1,
      Math.min(params.batchSize ?? DEFAULT_CLOSE_BATCH, MAX_CLOSE_BATCH),
    );

    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { id: true, status: true, solanaMintAddress: true },
    });
    if (!asset) throw new NotFoundException(`Asset ${assetId} not found`);

    const mintAddress = asset.solanaMintAddress;
    if (!isRealSolanaAddress(mintAddress)) {
      throw new BadRequestException(
        `Asset ${assetId} has no on-chain mint (TGE never ran) — there is no rent to recover`,
      );
    }
    if (asset.status !== AssetStatus.REDEEMED) {
      throw new BadRequestException(
        `Asset ${assetId} is ${asset.status}. Rent recovery is end-of-life only and ` +
          'closes accounts irreversibly — redeem the asset first.',
      );
    }

    // Destination: the FEE_PAYER, which funded every one of these deposits.
    // Resolve it BEFORE `ensureKey`, which would happily provision a brand-new
    // fee payer and send the rent to a key that never paid it.
    const destination = await this.signingService.getFeePayerPublicKey();
    if (!destination) {
      throw new ServiceUnavailableException(
        'No ACTIVE FEE_PAYER key — refusing to close accounts with nowhere to send the rent',
      );
    }
    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );

    // Nothing may still hold tokens. Two checks, deliberately: the cap table
    // names the holder that blocks the run, and the chain is the authority.
    const unburnt = await this.prisma.tokenHolding.findMany({
      where: { assetId, tokens: { gt: BigInt(0) } },
      select: { investorId: true, tokens: true },
      orderBy: { investorId: 'asc' },
    });
    if (unburnt.length > 0) {
      throw new BadRequestException(
        `Cannot recover rent: ${unburnt.length} holder(s) still hold tokens ` +
          `(e.g. holder ${unburnt[0].investorId} holds ${unburnt[0].tokens}). ` +
          'The redemption mop-up burn has not finished.',
      );
    }
    // Read the mint account ONCE, before anything else: it answers whether a
    // previous run already closed it, and closing ATAs does not change it.
    //
    // The order matters. `getMintSupply` THROWS on an account that no longer
    // exists ("could not find account"), so asking for supply first turned the
    // idempotent re-run — the whole point of a resumable job — into a crash.
    // Devnet caught this; the unit tests did not, because a stub that returns 0
    // is a looser contract than the chain's.
    const mintLamports = await this.withSendRetry(
      `read mint ${mintAddress}`,
      () => this.solanaProvider.getAccountLamports(mintAddress),
    );
    if (mintLamports !== null) {
      const supply = await this.solanaProvider.getMintSupply(mintAddress);
      if (supply > BigInt(0)) {
        throw new BadRequestException(
          `Cannot recover rent: mint ${mintAddress} still has supply ${supply}. ` +
            'A mint with live supply cannot be closed, and its accounts are not empty.',
        );
      }
    }

    const signatures: string[] = [];
    const ataSkipped: {
      ownerUserId: number | null;
      ataAddress: string;
      reason: string;
    }[] = [];
    let lamportsRecovered = 0;
    let ataClosed = 0;

    // ── 1. Token accounts ─────────────────────────────────────────────────────
    // Every ATA this asset ever opened, not just the cap table. The per-asset
    // RESERVED_HOLDING account has no TokenHolding row, and its rent strands
    // exactly like a holder's — CREATE_ATA ops record both the account and its
    // owner, so they are the fuller source. The cap table is unioned in for any
    // ATA created before its op row existed.
    const [holdings, ataOps] = await Promise.all([
      this.prisma.tokenHolding.findMany({
        where: { assetId, solanaATAAddress: { not: null } },
        select: { investorId: true, solanaATAAddress: true },
        orderBy: { investorId: 'asc' },
      }),
      this.prisma.onchainOperation.findMany({
        where: {
          assetId,
          type: OnchainOpType.CREATE_ATA,
          status: OnchainOpStatus.CONFIRMED,
        },
        select: { userId: true, payload: true },
        orderBy: { id: 'asc' },
      }),
    ]);

    type Candidate = {
      ownerUserId: number | null;
      ataAddress: string;
      /** From the op payload; null means "look the owner up by user". */
      ownerAddress: string | null;
    };
    const candidates = new Map<string, Candidate>();
    for (const op of ataOps) {
      const payload = op.payload as {
        ataAddress?: string;
        ownerAddress?: string;
      } | null;
      if (!payload?.ataAddress) continue;
      candidates.set(payload.ataAddress, {
        ownerUserId: op.userId,
        ataAddress: payload.ataAddress,
        ownerAddress: payload.ownerAddress ?? null,
      });
    }
    for (const holding of holdings) {
      const ataAddress = holding.solanaATAAddress as string;
      if (!candidates.has(ataAddress)) {
        candidates.set(ataAddress, {
          ownerUserId: holding.investorId,
          ataAddress,
          ownerAddress: null,
        });
      }
    }

    type Closeable = Candidate & { ownerKeyId: number; ownerKey: string };
    const closeable: (Closeable & { lamports: number })[] = [];

    for (const candidate of candidates.values()) {
      const { ataAddress, ownerUserId } = candidate;
      const skip = (reason: string) =>
        ataSkipped.push({ ownerUserId, ataAddress, reason });

      // The chain decides whether this account is still open — not our records.
      // A missing account is a prior run that already closed it, which is the
      // resume path, not an error.
      //
      // Retried and, on final failure, skipped rather than thrown: this is one
      // RPC read per account BEFORE any close happens, so on a 500-holder asset
      // a single dropped connection here used to abort the entire run without
      // recovering a lamport. Devnet did exactly that.
      let lamports: number | null;
      try {
        lamports = await this.withSendRetry(`read ${ataAddress}`, () =>
          this.solanaProvider.getAccountLamports(ataAddress),
        );
      } catch (error: unknown) {
        skip(
          `could not read the account: ${
            error instanceof Error ? error.message : String(error)
          }`.slice(0, 200),
        );
        continue;
      }
      if (lamports === null) {
        skip('account no longer exists on-chain — rent already recovered');
        continue;
      }

      // Only the account's owner can close it. Matching by public key covers
      // the per-asset RESERVED_HOLDING wallet as well as investors.
      const ownerKey = candidate.ownerAddress
        ? await this.prisma.solanaKey.findFirst({
            where: { publicKey: candidate.ownerAddress, status: 'ACTIVE' },
            select: { id: true, publicKey: true },
          })
        : ownerUserId === null
          ? null
          : await this.prisma.solanaKey.findFirst({
              where: {
                purpose: SolanaKeyPurpose.INVESTOR,
                userId: ownerUserId,
                status: 'ACTIVE',
              },
              select: { id: true, publicKey: true },
            });
      if (!ownerKey) {
        // Without the custodied key the rent is unreachable. Say so and finish
        // the rest of the run rather than failing everything.
        skip('no ACTIVE custodied owner key — cannot sign the close');
        continue;
      }
      closeable.push({
        ...candidate,
        ownerKeyId: ownerKey.id,
        ownerKey: ownerKey.publicKey,
        lamports,
      });
    }

    for (let i = 0; i < closeable.length; i += batchSize) {
      const batch = closeable.slice(i, i + batchSize);
      const batchLamports = batch.reduce((sum, a) => sum + a.lamports, 0);

      // A batch that fails must not abandon the batches after it. Over the ~72
      // transactions a 500-holder asset takes, a transient RPC failure is close
      // to certain — devnet produced "Blockhash not found" on the first long
      // run — and aborting there would leave the operator with an exception
      // instead of a report. Record the batch as skipped, keep going, and let
      // the (idempotent) re-run finish the remainder.
      let signature: string;
      try {
        ({ signature } = await this.withSendRetry(
          `close ${batch.length} account(s) of asset ${assetId}`,
          () =>
            this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
              this.withKeypairs(
                batch.map((a) => a.ownerKeyId),
                (accountOwners) =>
                  this.solanaProvider.closeTokenAccounts({
                    mintAddress,
                    accounts: batch.map((a) => ({
                      ataAddress: a.ataAddress,
                      ownerAddress: a.ownerKey,
                    })),
                    destination,
                    signers: { feePayer, accountOwners },
                  }),
              ),
            ),
        ));
      } catch (error: unknown) {
        const reason = `close transaction failed: ${
          error instanceof Error ? error.message : String(error)
        }`.slice(0, 300);
        for (const account of batch) {
          ataSkipped.push({
            ownerUserId: account.ownerUserId,
            ataAddress: account.ataAddress,
            reason,
          });
        }
        this.logger.error(
          `Rent recovery batch failed for asset ${assetId} (${batch.length} account(s)): ${reason}`,
        );
        continue;
      }

      // ONE row per transaction, not per account: `OnchainOperation.signature`
      // is unique, and the signature is the real unit of work. Per-holder
      // detail lives in the payload and in the audit row.
      await this.prisma.onchainOperation.create({
        data: {
          type: OnchainOpType.CLOSE_ACCOUNT,
          status: OnchainOpStatus.CONFIRMED,
          idempotencyKey: `close_ata_${assetId}_${randomUUID()}`,
          assetId,
          userId: batch.length === 1 ? batch[0].ownerUserId : null,
          payload: {
            mintAddress,
            destination,
            reason: params.reason,
            lamportsRecovered: batchLamports,
            closed: batch.map((a) => ({
              ownerUserId: a.ownerUserId,
              ataAddress: a.ataAddress,
              lamports: a.lamports,
            })),
          },
          signature,
          confirmedAt: new Date(),
        },
      });

      signatures.push(signature);
      lamportsRecovered += batchLamports;
      ataClosed += batch.length;
    }

    // ── 2. The mint ───────────────────────────────────────────────────────────
    let mintClosed = false;
    let mintSkippedReason: string | null = null;
    let mintCloseSignature: string | null = null;

    if (mintLamports === null) {
      mintSkippedReason =
        'mint account no longer exists on-chain — rent already recovered';
    } else if (
      ataSkipped.some((a) => !a.reason.startsWith('account no longer exists'))
    ) {
      // Any account we failed to close — no custodied key, or a transaction
      // that did not land — keeps the mint open. Leaving orphan token accounts
      // behind is survivable; closing their mint out from under them is not
      // something to do by accident, and the re-run needs the mint to still be
      // there to finish the job.
      mintSkippedReason =
        'left open: some holder accounts could not be closed, so the mint stays available for a later run';
    } else {
      // The mint close gets the same treatment as a batch: retried, and on
      // final failure reported rather than thrown. Everything above it has
      // already succeeded and been recorded — throwing here would discard a
      // report of real work to complain about the last step.
      try {
        ({ signature: mintCloseSignature } = await this.withSendRetry(
          `close mint of asset ${assetId}`,
          () =>
            this.signingService.withAuthoritySession(
              {
                assetId,
                purposes: [SolanaKeyPurpose.MINT_AUTHORITY],
                actorUserId,
                reason: `close mint for asset ${assetId}: ${params.reason}`,
              },
              (authorities) =>
                this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
                  this.solanaProvider.closeMint({
                    mintAddress,
                    destination,
                    signers: {
                      feePayer,
                      mintAuthority: authorities.get(
                        SolanaKeyPurpose.MINT_AUTHORITY,
                      ),
                    },
                  }),
                ),
            ),
        ));
      } catch (error: unknown) {
        mintSkippedReason = `close transaction failed: ${
          error instanceof Error ? error.message : String(error)
        }`.slice(0, 300);
        this.logger.error(
          `Rent recovery could not close the mint of asset ${assetId}: ${mintSkippedReason}`,
        );
      }
    }

    if (mintCloseSignature !== null && mintLamports !== null) {
      await this.prisma.onchainOperation.create({
        data: {
          type: OnchainOpType.CLOSE_MINT,
          status: OnchainOpStatus.CONFIRMED,
          idempotencyKey: `close_mint_${assetId}_${randomUUID()}`,
          assetId,
          payload: {
            mintAddress,
            destination,
            reason: params.reason,
            lamportsRecovered: mintLamports,
          },
          signature: mintCloseSignature,
          confirmedAt: new Date(),
        },
      });
      signatures.push(mintCloseSignature);
      lamportsRecovered += mintLamports;
      mintClosed = true;
    }

    // `Asset.solanaMintAddress` is deliberately NOT cleared. The mint existed,
    // issued a real supply and was redeemed; nulling it would make the public
    // page read "not yet created" for an asset that ran its whole life. Closure
    // is recorded as state (the CLOSE_MINT op, which `deriveMintState` reads),
    // never as absence.

    const solRecovered = lamportsRecovered / 1_000_000_000;
    await this.auditLogService.create({
      userId: actorUserId,
      action: 'TOKENIZATION:RENT_RECOVERED',
      entityType: 'ASSET',
      entityId: assetId,
      details: {
        mintAddress,
        destination,
        ataClosed,
        ataSkipped,
        mintClosed,
        mintSkippedReason,
        lamportsRecovered: String(lamportsRecovered),
        solRecovered,
        signatures,
        reason: params.reason,
      },
    });
    this.logger.log(
      `Rent recovery for asset ${assetId}: closed ${ataClosed} ATA(s)` +
        `${mintClosed ? ' + the mint' : ''}, recovered ${solRecovered} SOL to ${destination}` +
        `${ataSkipped.length ? ` (${ataSkipped.length} account(s) skipped)` : ''}`,
    );

    return {
      mintAddress,
      destination,
      ataClosed,
      ataSkipped,
      mintClosed,
      mintSkippedReason,
      lamportsRecovered: String(lamportsRecovered),
      solRecovered,
      signatures,
    };
  }

  /**
   * Retry a transaction send through transient RPC failures.
   *
   * Not defensive padding: devnet produced `Blockhash not found` on the first
   * long run, and a 500-holder asset takes ~72 transactions, so at any
   * per-transaction failure rate worth naming, an unretried run will not finish.
   * Mainnet RPCs drop blockhashes for the same reasons.
   *
   * Only transient failures retry. A chain-level refusal — supply outstanding,
   * wrong authority, a transaction too large — is a real answer and repeating it
   * would only waste fees.
   *
   * A send that actually landed but whose confirmation was lost will fail its
   * retry (the account is already gone) and be reported as failed. That is a
   * pessimistic report, never a loss: the rent is already back, and the
   * idempotent re-run sees the account missing and says so.
   */
  private async withSendRetry<T>(
    label: string,
    fn: () => Promise<T>,
    attempts = 3,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await fn();
      } catch (error: unknown) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!TRANSIENT_SEND_ERROR.test(message) || attempt === attempts) break;
        const backoffMs = 1_000 * attempt;
        this.logger.warn(
          `${label}: transient failure on attempt ${attempt}/${attempts} (${message.slice(0, 120)}) — retrying in ${backoffMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    throw lastError;
  }

  /**
   * Open one `withKeypair` scope per key and hand all the keypairs to `fn` at
   * once — a batch close needs every owner's signature in the same transaction.
   * Nesting rather than collecting keeps `withKeypair`'s zeroise-on-exit
   * guarantee: each secret is wiped as its own scope unwinds.
   */
  private withKeypairs<T>(
    keyIds: number[],
    fn: (keypairs: Keypair[]) => Promise<T>,
  ): Promise<T> {
    const open = (index: number, acc: Keypair[]): Promise<T> =>
      index === keyIds.length
        ? fn(acc)
        : this.signingService.withKeypair(keyIds[index], (keypair) =>
            open(index + 1, [...acc, keypair]),
          );
    return open(0, []);
  }

  /**
   * The Helius webhook watch set: every REAL mint + the fee payer(s) ONLY.
   *
   * Why not investor/authority/treasury wallets: every token operation on our
   * assets (transferChecked/mintTo/burnChecked/freeze/thaw/setAuthority) must
   * reference the asset's MINT account — including an attacker moving tokens
   * with a stolen investor key — so mints give complete token-movement
   * coverage at O(assets) addresses instead of O(investors), against Helius's
   * 100k-address cap and per-push credit cost. The FEE_PAYER is the one
   * address with SOL-side threat surface (drain detection, faster than the
   * hourly float cron) and is near-free to watch: Helius pushes once per
   * TRANSACTION, and our token txs already push via the mint match.
   */
  async getWatchedAddresses(): Promise<{
    wallets: string[];
    mints: string[];
  }> {
    const [keys, assets] = await Promise.all([
      this.prisma.solanaKey.findMany({
        where: { status: 'ACTIVE', purpose: SolanaKeyPurpose.FEE_PAYER },
        select: { publicKey: true },
      }),
      this.prisma.asset.findMany({
        where: { NOT: { solanaMintAddress: { startsWith: 'mint_' } } },
        select: { solanaMintAddress: true },
      }),
    ]);
    // Base58 validation (not just prefix checks): seed/mock placeholders
    // (BVseed1Active..., mint_<uuid>) are NOT real keys and must never reach
    // the Helius webhook config.
    return {
      wallets: keys.map((k) => k.publicKey).filter(isRealSolanaAddress),
      mints: assets.map((a) => a.solanaMintAddress).filter(isRealSolanaAddress),
    };
  }

  private async resolveHolderAta(
    assetId: number,
    ownerUserId: number,
  ): Promise<{
    mintAddress: string;
    ata: string;
    ownerKeyId: number;
    ownerPublicKey: string;
  }> {
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { solanaMintAddress: true },
    });
    if (!asset || asset.solanaMintAddress.startsWith('mint_')) {
      throw new NotFoundException(
        `Asset ${assetId} has no on-chain mint (TGE not run)`,
      );
    }
    const holding = await this.prisma.tokenHolding.findUnique({
      where: {
        investorId_assetId: { investorId: ownerUserId, assetId },
      },
      select: { solanaATAAddress: true },
    });
    if (!holding?.solanaATAAddress) {
      throw new NotFoundException(
        `Holder ${ownerUserId} has no ATA for asset ${assetId}`,
      );
    }
    const ownerKey = await this.prisma.solanaKey.findFirst({
      where: {
        purpose: SolanaKeyPurpose.INVESTOR,
        userId: ownerUserId,
        status: 'ACTIVE',
      },
      select: { id: true, publicKey: true },
    });
    if (!ownerKey) {
      throw new NotFoundException(
        `Holder ${ownerUserId} has no token wallet key`,
      );
    }
    return {
      mintAddress: asset.solanaMintAddress,
      ata: holding.solanaATAAddress,
      ownerKeyId: ownerKey.id,
      ownerPublicKey: ownerKey.publicKey,
    };
  }
}
