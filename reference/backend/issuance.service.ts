/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  OnchainOpStatus,
  OnchainOpType,
  PreAllocationStatus,
  SolanaKeyPurpose,
  TgeStatus,
} from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditLogService } from '@/modules/audit-log/audit-log.service';
import {
  SOLANA_PROVIDER,
  SolanaProviderInterface,
  SolanaSigners,
} from './interfaces/solana-provider.interface';
import { SigningService } from './signing/signing.service';
import { SupplyLedgerService } from './supply-ledger.service';
import { expectedNetOnAta } from './ata-recovery.util';

/**
 * Post-TGE issuance (T5.5e) — the two RESERVED_HOLDING outflows of the
 * fixed-supply model (decision 2):
 *
 *  • CLAIM RELEASE — a pre-allocation's investment CONFIRMS (cash leg valid,
 *    spec §F) → platform-signed TRANSFER reserved-holding → claimant ATA.
 *    NO MINT, supply unchanged; ledger `reserved → issued`. KYC gate + audit
 *    only (decision 4) — the release is system-signed on confirmation, never
 *    a discretionary treasury move.
 *  • EXPIRY BURN — `expiresAt` passes unconverted → status EXPIRED; post-TGE
 *    the reserved tokens BURN (supply shrinks); ledger `reserved → burned`.
 *
 * Invariant maintained throughout: reserved-holding ATA balance ==
 * Σ un-released, un-burned reserved allocations (T5.5g sweeps verify).
 * Pre-TGE, both paths are pure status changes — nothing exists on-chain yet
 * (a pre-TGE conversion is minted BY the TGE as a regular investment; a
 * pre-TGE expiry simply drops out of the TGE snapshot).
 */
@Injectable()
export class IssuanceService {
  private readonly logger = new Logger(IssuanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly signingService: SigningService,
    private readonly supplyLedgerService: SupplyLedgerService,
    private readonly auditLogService: AuditLogService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  // ── Claim release ─────────────────────────────────────────────────────────

  /**
   * Best-effort hook after an investment CONFIRMS (investments.service).
   * No-ops unless: live provider, the investment is a converted
   * pre-allocation, and the asset's TGE is COMPLETED (i.e. the tokens sit
   * pre-minted in RESERVED_HOLDING). Idempotent via `claim_release_{paId}`;
   * a failure never unwinds the confirmed investment — re-runs resume, and
   * the T5.5g sweep surfaces any claim left unreleased.
   */
  async releaseClaimForInvestment(
    investmentId: number,
    actorUserId: number,
  ): Promise<void> {
    if (!this.solanaProvider.isLive()) return;
    const preAllocation = await this.prisma.preAllocation.findUnique({
      where: { investmentId },
      include: { investment: true },
    });
    if (!preAllocation) return; // a regular investment — nothing to release
    const tge = await this.prisma.tGEEvent.findUnique({
      where: { assetId: preAllocation.assetId },
    });
    if (tge?.status !== TgeStatus.COMPLETED) {
      // Pre-TGE confirm: the TGE itself will mint this as a regular
      // CONFIRMED-investment leg — releasing here would double-issue.
      return;
    }

    const assetId = preAllocation.assetId;
    const investorId = preAllocation.investment!.investorId;
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { solanaMintAddress: true },
    });
    const mintAddress = asset!.solanaMintAddress;
    const amount = preAllocation.allocatedTokens;
    const idempotencyKey = `claim_release_${preAllocation.id}`;

    const op = await this.prisma.onchainOperation.upsert({
      where: { idempotencyKey },
      create: {
        type: OnchainOpType.TRANSFER,
        idempotencyKey,
        assetId,
        userId: investorId,
        investmentId,
        payload: { amount: amount.toString(), mintAddress },
      },
      update: {},
    });
    if (op.status === OnchainOpStatus.CONFIRMED) return; // already released

    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );
    const reservedKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.RESERVED_HOLDING,
      { assetId },
    );
    const investorKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.INVESTOR,
      { userId: investorId },
    );

    try {
      // Freeze authority session: the claimant's ATA may need create+thaw —
      // that thaw is the on-chain KYC-allowlist admission (audit row = the
      // decision-4 control point).
      await this.signingService.withAuthoritySession(
        {
          assetId,
          purposes: [SolanaKeyPurpose.FREEZE_AUTHORITY],
          actorUserId,
          reason: `pre-allocation claim release #${preAllocation.id}`,
        },
        (authorities) =>
          this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
            this.signingService.withKeypair(
              reservedKey.id,
              async (reservedOwner) => {
                const signers: SolanaSigners = {
                  feePayer,
                  freezeAuthority: authorities.get(
                    SolanaKeyPurpose.FREEZE_AUTHORITY,
                  ),
                  sourceOwner: reservedOwner,
                };
                const { ataAddress: claimantAta } =
                  await this.solanaProvider.ensureThawedAta({
                    mintAddress,
                    ownerAddress: investorKey.publicKey,
                    signers,
                  });
                const { ataAddress: reservedAta } =
                  await this.solanaProvider.ensureThawedAta({
                    mintAddress,
                    ownerAddress: reservedKey.publicKey,
                    signers,
                  });

                // Crash recovery: if a prior run's transfer landed before the
                // op row was updated, the claimant ATA already covers all
                // CONFIRMED inbound ops + this amount — do NOT re-transfer.
                if (
                  op.attempts > 0 &&
                  (await this.landedOnAta(claimantAta, amount))
                ) {
                  await this.prisma.onchainOperation.update({
                    where: { id: op.id },
                    data: {
                      status: OnchainOpStatus.CONFIRMED,
                      error: 'recovered-by-balance-check (signature unknown)',
                      confirmedAt: new Date(),
                    },
                  });
                  return;
                }

                const { signature } = await this.solanaProvider.transferTokens({
                  mintAddress,
                  sourceAta: reservedAta,
                  destinationAta: claimantAta,
                  sourceOwner: reservedKey.publicKey,
                  amount,
                  signers,
                });
                await this.prisma.onchainOperation.update({
                  where: { id: op.id },
                  data: {
                    status: OnchainOpStatus.CONFIRMED,
                    signature,
                    attempts: { increment: 1 },
                    error: null,
                    confirmedAt: new Date(),
                    payload: {
                      amount: amount.toString(),
                      mintAddress,
                      destinationAta: claimantAta,
                      sourceAta: reservedAta,
                    },
                  },
                });
              },
            ),
          ),
      );

      await this.supplyLedgerService.recordMove({
        assetId,
        from: 'reserved',
        to: 'issued',
        tokens: amount,
        reference: idempotencyKey,
        metaData: { preAllocationId: preAllocation.id, investmentId },
      });
      // confirm() already incremented TokenHolding.tokens for this investment
      // (the cap-table effect of the CONFIRMED investment) — only the ATA
      // backfill belongs to the release.
      const holding = await this.prisma.tokenHolding.findUnique({
        where: { investorId_assetId: { investorId, assetId } },
      });
      if (holding && !holding.solanaATAAddress) {
        const op2 = await this.prisma.onchainOperation.findUnique({
          where: { idempotencyKey },
          select: { payload: true },
        });
        const ata = (op2?.payload as { destinationAta?: string })
          ?.destinationAta;
        if (ata) {
          await this.prisma.tokenHolding.update({
            where: { investorId_assetId: { investorId, assetId } },
            data: { solanaATAAddress: ata },
          });
        }
      }
      await this.auditLogService.create({
        userId: actorUserId,
        action: 'TOKENIZATION:CLAIM_RELEASE',
        entityType: 'PRE_ALLOCATION',
        entityId: preAllocation.id,
        details: {
          investmentId,
          assetId,
          tokens: amount.toString(),
          idempotencyKey,
        },
      });
      this.logger.log(
        `Claim released: pre-allocation ${preAllocation.id} → investor ${investorId} (${amount} tokens, no mint)`,
      );
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.error(`Claim release ${idempotencyKey} failed: ${message}`);
      await this.prisma.onchainOperation
        .update({
          where: { id: op.id },
          data: {
            status: OnchainOpStatus.FAILED,
            attempts: { increment: 1 },
            error: message.slice(0, 500),
          },
        })
        .catch(() => undefined);
      throw error; // caller (confirm hook) catches — non-fatal there
    }
  }

  // ── Expiry ─────────────────────────────────────────────────────────────────

  /**
   * Flip past-`expiresAt` RESERVED/ACCEPTED allocations to EXPIRED (both
   * modes); post-TGE (live) additionally BURN the reserved tokens — supply
   * shrinks, deliberately (re-offering expired reservations is out of MVP).
   * Returns how many were expired. Called by the tokenization cron (daily).
   */
  async expirePreAllocations(now = new Date()): Promise<number> {
    const due = await this.prisma.preAllocation.findMany({
      where: {
        status: {
          in: [PreAllocationStatus.RESERVED, PreAllocationStatus.ACCEPTED],
        },
        expiresAt: { not: null, lt: now },
      },
      orderBy: { id: 'asc' },
    });
    for (const pa of due) {
      await this.prisma.preAllocation.update({
        where: { id: pa.id },
        data: { status: PreAllocationStatus.EXPIRED },
      });
      await this.auditLogService.create({
        action: 'TOKENIZATION:PREALLOCATION_EXPIRED',
        entityType: 'PRE_ALLOCATION',
        entityId: pa.id,
        details: {
          assetId: pa.assetId,
          entityId: pa.entityId,
          tokens: pa.allocatedTokens.toString(),
        },
      });
      if (!this.solanaProvider.isLive()) continue;
      const tge = await this.prisma.tGEEvent.findUnique({
        where: { assetId: pa.assetId },
      });
      if (tge?.status !== TgeStatus.COMPLETED) continue; // nothing minted yet
      try {
        await this.burnExpiredAllocation(pa.id, pa.assetId, pa.allocatedTokens);
      } catch (error) {
        // Status stays EXPIRED; the burn op is FAILED and the next cron run
        // (or T5.5g reconciliation) retries — never blocks the batch.
        this.logger.error(
          `Expiry burn for pre-allocation ${pa.id} failed (will retry): ${(error as Error)?.message}`,
        );
      }
    }
    return due.length;
  }

  /** Idempotent post-TGE burn of one expired allocation from RESERVED_HOLDING. */
  async burnExpiredAllocation(
    preAllocationId: number,
    assetId: number,
    amount: bigint,
  ): Promise<void> {
    const idempotencyKey = `expiry_burn_${preAllocationId}`;
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { solanaMintAddress: true },
    });
    const mintAddress = asset!.solanaMintAddress;
    const op = await this.prisma.onchainOperation.upsert({
      where: { idempotencyKey },
      create: {
        type: OnchainOpType.BURN,
        idempotencyKey,
        assetId,
        payload: { amount: amount.toString(), mintAddress },
      },
      update: {},
    });
    if (op.status === OnchainOpStatus.CONFIRMED) return;

    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );
    const reservedKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.RESERVED_HOLDING,
      { assetId },
    );
    try {
      await this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
        this.signingService.withKeypair(
          reservedKey.id,
          async (reservedOwner) => {
            const { ataAddress: reservedAta } =
              await this.solanaProvider.ensureThawedAta({
                mintAddress,
                ownerAddress: reservedKey.publicKey,
                signers: { feePayer }, // thaw never needed here post-TGE
              });
            const { signature } = await this.solanaProvider.burnTokens({
              mintAddress,
              sourceAta: reservedAta,
              sourceOwner: reservedKey.publicKey,
              amount,
              signers: { feePayer, sourceOwner: reservedOwner },
            });
            await this.prisma.onchainOperation.update({
              where: { id: op.id },
              data: {
                status: OnchainOpStatus.CONFIRMED,
                signature,
                attempts: { increment: 1 },
                error: null,
                confirmedAt: new Date(),
                payload: {
                  amount: amount.toString(),
                  mintAddress,
                  sourceAta: reservedAta,
                },
              },
            });
          },
        ),
      );
      await this.supplyLedgerService.recordMove({
        assetId,
        from: 'reserved',
        to: 'burned',
        tokens: amount,
        reference: idempotencyKey,
        metaData: { preAllocationId },
      });
      await this.auditLogService.create({
        action: 'TOKENIZATION:EXPIRY_BURN',
        entityType: 'PRE_ALLOCATION',
        entityId: preAllocationId,
        details: { assetId, tokens: amount.toString(), idempotencyKey },
      });
      this.logger.log(
        `Expiry burn: pre-allocation ${preAllocationId} (${amount} tokens, supply reduced)`,
      );
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      await this.prisma.onchainOperation
        .update({
          where: { id: op.id },
          data: {
            status: OnchainOpStatus.FAILED,
            attempts: { increment: 1 },
            error: message.slice(0, 500),
          },
        })
        .catch(() => undefined);
      throw error;
    }
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  /** Landed-check via the shared netted rule (see ata-recovery.util). */
  private async landedOnAta(ata: string, amount: bigint): Promise<boolean> {
    const expected = await expectedNetOnAta(this.prisma, ata);
    const actual = await this.solanaProvider.getTokenBalance(ata);
    return actual >= expected + amount;
  }
}
