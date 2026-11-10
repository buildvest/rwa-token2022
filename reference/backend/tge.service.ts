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
} from '@nestjs/common';
import {
  AssetRaiseOutcome,
  AssetStatus,
  Investment,
  InvestmentStatus,
  OnchainOperation,
  OnchainOpStatus,
  OnchainOpType,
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
import { TokenizationService } from './tokenization.service';
import { expectedNetOnAta } from './ata-recovery.util';
import { isRealSolanaAddress } from './solana-address.util';
import { HeliusSyncService } from './helius-sync.service';

export interface TgeRunSummary {
  assetId: number;
  tgeEventId: number;
  status: TgeStatus;
  mintAddress: string;
  investorCount: number;
  /** Whole tokens minted to investor ATAs (Number for envelope parity with the mock). */
  tokensIssued: number;
  /** Whole tokens minted to the RESERVED_HOLDING wallet (decision 2). */
  reservedEarmark: number;
  opsFailed: number;
}

/**
 * The REAL TGE (T5.5d) — the SINGLE mint event per asset (fixed-supply model,
 * decisions 2/3): requires the sale closed; mints sold entitlements to investor
 * ATAs and un-converted PreAllocations to the per-asset RESERVED_HOLDING
 * wallet, exactly once. Post-TGE nothing mints: claims transfer (T5.5e),
 * expiries burn, further raises are successor listings.
 *
 * Crash-safety: every mint is an OnchainOperation with a unique idempotencyKey
 * (`tge_mint_inv_{investmentId}` / `tge_mint_prealloc_{id}`). A re-trigger
 * resumes: CONFIRMED ops are skipped; ops whose tx may have landed during a
 * crash are recovered by an ATA balance check (expected-confirmed vs actual)
 * BEFORE any resubmission, so a double mint is structurally prevented; FAILED
 * ops retry. The whole run signs inside ONE audit-logged authority session
 * (spec §I.4: "per use" = one admin-triggered job).
 *
 * Cash never moves here (platform money rule) — the raise settled long before
 * TGE on the Blnk/PSA/Circle rails; this issues the entitlement register only.
 */
@Injectable()
export class TgeService {
  private readonly logger = new Logger(TgeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly signingService: SigningService,
    private readonly tokenizationService: TokenizationService,
    private readonly supplyLedgerService: SupplyLedgerService,
    private readonly auditLogService: AuditLogService,
    private readonly heliusSyncService: HeliusSyncService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  /** Lets AdminService.triggerTge branch without knowing about providers. */
  isLiveTge(): boolean {
    return this.solanaProvider.isLive();
  }

  async runTge(assetId: number, actorUserId: number): Promise<TgeRunSummary> {
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
    });
    if (!asset) throw new NotFoundException(`Asset #${assetId} not found`);

    // ── Gate (decision 2/3): supply mints exactly once, AFTER the sale closes ──
    const saleClosed =
      asset.status === AssetStatus.SOLD_OUT ||
      (asset.saleEndAt !== null && asset.saleEndAt.getTime() <= Date.now());
    if (!saleClosed) {
      throw new BadRequestException(
        `TGE requires the sale closed (saleEndAt passed or SOLD_OUT) — asset ${assetId} is ${asset.status} with saleEndAt ${asset.saleEndAt?.toISOString()}. The fixed-supply model forbids minting while entitlements can still change.`,
      );
    }

    // 🔴 §40.7 — A FAILED RAISE MUST NOT MINT.
    //
    // The gate above asks only whether the sale is CLOSED, not whether it
    // SUCCEEDED. `saleEndAt` passing is enough to satisfy it — so an
    // undersubscribed offering whose end date had gone by could be minted
    // on-chain, issuing real Token-2022 supply to investors who were about to
    // be refunded. Whether that happened depended on the order somebody
    // pressed two buttons in.
    //
    // It also makes the refund path cheap: §40.8 reverses the cap table in
    // Postgres and needs no on-chain burn, which is only true while this gate
    // holds. ⚠️ Loosening it means `refundForFailedRaise` needs a burn.
    if (asset.raiseOutcome === AssetRaiseOutcome.FAILED) {
      throw new BadRequestException(
        `Asset ${assetId}'s raise FAILED (closed ${asset.raiseClosedAt?.toISOString()}) — ` +
          'it did not reach its minimum raise, so every investor is being ' +
          'refunded and there is no supply to mint. Minting here would issue ' +
          'tokens for an offering that did not happen.',
      );
    }

    // ── Re-trigger is a no-op once COMPLETED ────────────────────────────────────
    // ...but only when the asset actually carries a real on-chain mint. Seeded
    // fixtures ship a COMPLETED TGEEvent alongside a `mint_seedN_…` placeholder,
    // and in live mode that combination used to short-circuit here forever: the
    // asset could never mint, so every downstream token leg failed with
    // "no on-chain mint (TGE not run)" while the TGE looked done. Treat a
    // COMPLETED-but-unminted TGE as resumable so it self-heals.
    const existing = await this.prisma.tGEEvent.findUnique({
      where: { assetId },
    });
    // In mock mode the placeholder address IS the mint of record, so a COMPLETED
    // TGE is genuinely done. Only live mode requires a real on-chain mint.
    const mintIsAuthoritative =
      !this.solanaProvider.isLive() ||
      isRealSolanaAddress(asset.solanaMintAddress);
    if (existing?.status === TgeStatus.COMPLETED && mintIsAuthoritative) {
      this.logger.log(`TGE for asset ${assetId} already COMPLETED — no-op`);
      return this.summarize(assetId, existing.id, asset.solanaMintAddress);
    }
    if (existing?.status === TgeStatus.COMPLETED) {
      this.logger.warn(
        `TGE for asset ${assetId} is COMPLETED but its mint "${asset.solanaMintAddress}" is a placeholder — resuming so the real mint is created`,
      );
    }
    const tge =
      existing ??
      (await this.prisma.tGEEvent.create({
        data: { assetId, triggeredById: actorUserId },
      }));

    // ── Step (a): the mint (idempotent — T5.5c) ────────────────────────────────
    const { mintAddress } =
      await this.tokenizationService.createAssetMintForAsset(
        assetId,
        actorUserId,
      );
    await this.prisma.tGEEvent.update({
      where: { id: tge.id },
      data: {
        status: TgeStatus.MINT_CREATED,
        mintSignature: (
          await this.prisma.onchainOperation.findUnique({
            where: { idempotencyKey: `create_mint_${assetId}` },
            select: { signature: true },
          })
        )?.signature,
      },
    });

    // ── Entitlements (final — sale is closed) ──────────────────────────────────
    const investments = await this.prisma.investment.findMany({
      where: {
        assetId,
        status: InvestmentStatus.CONFIRMED,
        deletedAt: null,
      },
      orderBy: { id: 'asc' },
    });
    // Reserved snapshot: un-converted allocations PLUS converted ones whose
    // investment has not CONFIRMED yet (T5.5e gap-fix: such a claim is in
    // neither the CONFIRMED-investment legs nor the plain reserved set — its
    // tokens must exist in RESERVED_HOLDING so the post-confirm claim release
    // can transfer them; otherwise the fixed-supply model would strand it).
    const preAllocations = await this.prisma.preAllocation.findMany({
      where: {
        assetId,
        OR: [
          { status: { in: ['RESERVED', 'ACCEPTED'] } },
          {
            status: 'CONVERTED',
            investment: { isNot: { status: InvestmentStatus.CONFIRMED } },
          },
        ],
      },
      orderBy: { id: 'asc' },
    });

    await this.prisma.tGEEvent.update({
      where: { id: tge.id },
      data: { status: TgeStatus.DISTRIBUTING },
    });

    // ── Distribute inside ONE authority session (mint + freeze, job-scoped) ────
    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );
    const reservedHolding = await this.signingService.ensureKey(
      SolanaKeyPurpose.RESERVED_HOLDING,
      { assetId },
    );

    let opsFailed = 0;
    await this.signingService.withAuthoritySession(
      {
        assetId,
        purposes: [
          SolanaKeyPurpose.MINT_AUTHORITY,
          SolanaKeyPurpose.FREEZE_AUTHORITY,
        ],
        actorUserId,
        reason: `TGE distribution (${investments.length} investments, ${preAllocations.length} pre-allocations)`,
      },
      (authorities) =>
        this.signingService.withKeypair(feePayerKey.id, async (feePayer) => {
          const signers: SolanaSigners = {
            feePayer,
            mintAuthority: authorities.get(SolanaKeyPurpose.MINT_AUTHORITY),
            freezeAuthority: authorities.get(SolanaKeyPurpose.FREEZE_AUTHORITY),
          };

          // Investor legs — group investments per investor (one wallet/ATA each).
          const byInvestor = new Map<number, Investment[]>();
          for (const inv of investments) {
            const list = byInvestor.get(inv.investorId) ?? [];
            list.push(inv);
            byInvestor.set(inv.investorId, list);
          }

          for (const [investorId, invs] of byInvestor) {
            const ata = await this.ensureInvestorAta(
              assetId,
              investorId,
              mintAddress,
              signers,
            );
            if (!ata) {
              opsFailed += invs.length;
              continue; // ATA failure fails all this investor's mints; retryable
            }
            for (const inv of invs) {
              const ok = await this.driveMintOp({
                idempotencyKey: `tge_mint_inv_${inv.id}`,
                assetId,
                userId: investorId,
                investmentId: inv.id,
                amount: inv.tokensReceived,
                destinationAta: ata,
                mintAddress,
                signers,
                onConfirmed: async () => {
                  await this.supplyLedgerService.recordMove({
                    assetId,
                    from: 'unissued',
                    to: 'issued',
                    tokens: inv.tokensReceived,
                    reference: `tge_mint_inv_${inv.id}`,
                    metaData: { investmentId: inv.id, investorId },
                  });
                  if (!inv.tokensIssuedAt) {
                    await this.prisma.investment.update({
                      where: { id: inv.id },
                      data: { tokensIssuedAt: new Date() },
                    });
                  }
                },
              });
              if (!ok) opsFailed += 1;
            }
            // Cap-table upsert: Σ tokensReceived over this investor's CONFIRMED
            // ops (recomputed from the ops table — resume-safe).
            await this.upsertHolding(assetId, investorId, ata);
          }

          // Reserved legs — one attributable op per un-converted PreAllocation.
          if (preAllocations.length > 0) {
            const reservedAta = await this.ensureOwnerAta(
              `tge_ata_reserved_${assetId}`,
              assetId,
              reservedHolding.publicKey,
              mintAddress,
              signers,
            );
            if (!reservedAta) {
              opsFailed += preAllocations.length;
            } else {
              for (const pa of preAllocations) {
                const ok = await this.driveMintOp({
                  idempotencyKey: `tge_mint_prealloc_${pa.id}`,
                  assetId,
                  amount: pa.allocatedTokens,
                  destinationAta: reservedAta,
                  mintAddress,
                  signers,
                  onConfirmed: async () => {
                    await this.supplyLedgerService.recordMove({
                      assetId,
                      from: 'unissued',
                      to: 'reserved',
                      tokens: pa.allocatedTokens,
                      reference: `tge_mint_prealloc_${pa.id}`,
                      metaData: {
                        preAllocationId: pa.id,
                        entityId: pa.entityId,
                      },
                    });
                  },
                });
                if (!ok) opsFailed += 1;
              }
            }
          }
          return null;
        }),
    );

    // ── Finalize ────────────────────────────────────────────────────────────────
    const totals = await this.confirmedTotals(assetId);
    const finalStatus =
      opsFailed === 0 ? TgeStatus.COMPLETED : TgeStatus.DISTRIBUTING;
    await this.prisma.tGEEvent.update({
      where: { id: tge.id },
      data: {
        status: finalStatus,
        totalTokensMinted: totals.issued + totals.reserved,
        reservedEarmark: totals.reserved,
        error:
          opsFailed === 0
            ? null
            : `${opsFailed} op(s) failed — re-trigger TGE to resume`,
      },
    });
    await this.auditLogService.create({
      userId: actorUserId,
      action: 'TOKENIZATION:TGE_RUN',
      entityType: 'ASSET',
      entityId: assetId,
      details: {
        tgeEventId: tge.id,
        status: finalStatus,
        mintAddress,
        tokensIssued: totals.issued.toString(),
        reservedEarmark: totals.reserved.toString(),
        opsFailed,
      },
    });
    this.logger.log(
      `TGE asset ${assetId}: ${finalStatus} (issued=${totals.issued}, reserved=${totals.reserved}, failed=${opsFailed})`,
    );
    // A TGE grows the watched set (new mint + authority/investor keys) — push
    // it to the Helius webhook now rather than waiting for the hourly cron.
    // Fire-and-forget: sync is anomaly-coverage optimisation, never a gate.
    void this.heliusSyncService
      .sync()
      .catch((err: unknown) =>
        this.logger.warn(
          `Post-TGE Helius sync failed (hourly cron will retry): ${(err as Error)?.message}`,
        ),
      );
    return this.summarize(assetId, tge.id, mintAddress);
  }

  // ── Op driver (crash-safe, idempotent) ────────────────────────────────────────

  /**
   * Drive one MINT_TO op to CONFIRMED. Recovery rule: if the destination ATA's
   * actual balance already covers all CONFIRMED ops for that ATA plus THIS op's
   * amount, a previous run's tx landed before we persisted its signature —
   * mark CONFIRMED (recovered) instead of resubmitting. This is what makes a
   * crash mid-batch resumable without ever double-minting.
   */
  private async driveMintOp(params: {
    idempotencyKey: string;
    assetId: number;
    userId?: number;
    investmentId?: number;
    amount: bigint;
    destinationAta: string;
    mintAddress: string;
    signers: SolanaSigners;
    onConfirmed: () => Promise<void>;
  }): Promise<boolean> {
    const op = await this.prisma.onchainOperation.upsert({
      where: { idempotencyKey: params.idempotencyKey },
      create: {
        type: OnchainOpType.MINT_TO,
        idempotencyKey: params.idempotencyKey,
        assetId: params.assetId,
        userId: params.userId,
        investmentId: params.investmentId,
        payload: {
          amount: params.amount.toString(),
          destinationAta: params.destinationAta,
          mintAddress: params.mintAddress,
        },
      },
      update: {},
    });
    if (op.status === OnchainOpStatus.CONFIRMED) return true;

    try {
      const recovered = await this.recoverIfLanded(op, params);
      if (recovered) {
        await params.onConfirmed();
        return true;
      }
      const { signature } = await this.solanaProvider.mintTo({
        mintAddress: params.mintAddress,
        destinationAta: params.destinationAta,
        amount: params.amount,
        signers: params.signers,
      });
      await this.prisma.onchainOperation.update({
        where: { id: op.id },
        data: {
          status: OnchainOpStatus.CONFIRMED,
          signature,
          attempts: { increment: 1 },
          error: null,
          confirmedAt: new Date(),
        },
      });
      await params.onConfirmed();
      return true;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.error(`Op ${params.idempotencyKey} failed: ${message}`);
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
      return false;
    }
  }

  /** Balance-check recovery (see driveMintOp doc). */
  private async recoverIfLanded(
    op: OnchainOperation,
    params: { amount: bigint; destinationAta: string },
  ): Promise<boolean> {
    if (op.attempts === 0 && op.status === OnchainOpStatus.PENDING) {
      return false; // fresh op from THIS run — nothing can have landed yet
    }
    const expectedConfirmed = await expectedNetOnAta(
      this.prisma,
      params.destinationAta,
    );
    const actual = await this.solanaProvider.getTokenBalance(
      params.destinationAta,
    );
    if (actual >= expectedConfirmed + params.amount) {
      this.logger.warn(
        `Op ${op.idempotencyKey}: recovered by balance check (${actual} ≥ ${expectedConfirmed} + ${params.amount}) — a prior run's tx landed; NOT resubmitting`,
      );
      await this.prisma.onchainOperation.update({
        where: { id: op.id },
        data: {
          status: OnchainOpStatus.CONFIRMED,
          error: 'recovered-by-balance-check (signature unknown)',
          confirmedAt: new Date(),
        },
      });
      return true;
    }
    return false;
  }

  // ── ATA helpers ───────────────────────────────────────────────────────────────

  private async ensureInvestorAta(
    assetId: number,
    investorId: number,
    mintAddress: string,
    signers: SolanaSigners,
  ): Promise<string | null> {
    const wallet = await this.signingService.ensureKey(
      SolanaKeyPurpose.INVESTOR,
      { userId: investorId },
    );
    return this.ensureOwnerAta(
      `tge_ata_${assetId}_u${investorId}`,
      assetId,
      wallet.publicKey,
      mintAddress,
      signers,
      investorId,
    );
  }

  /** Idempotent ATA ensure+thaw; records a CREATE_ATA op when a tx actually ran
   *  (fee metering §E). Returns null on failure (caller counts + continues). */
  private async ensureOwnerAta(
    idempotencyKey: string,
    assetId: number,
    ownerAddress: string,
    mintAddress: string,
    signers: SolanaSigners,
    userId?: number,
  ): Promise<string | null> {
    try {
      const { ataAddress, signature } =
        await this.solanaProvider.ensureThawedAta({
          mintAddress,
          ownerAddress,
          signers,
        });
      if (signature) {
        await this.prisma.onchainOperation.upsert({
          where: { idempotencyKey },
          create: {
            type: OnchainOpType.CREATE_ATA,
            status: OnchainOpStatus.CONFIRMED,
            idempotencyKey,
            assetId,
            userId,
            payload: { ataAddress, ownerAddress, mintAddress },
            signature,
            confirmedAt: new Date(),
          },
          update: {
            status: OnchainOpStatus.CONFIRMED,
            signature,
            confirmedAt: new Date(),
          },
        });
      }
      return ataAddress;
    } catch (error) {
      this.logger.error(
        `ATA ensure failed (${idempotencyKey}): ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  // ── Cap table + totals ────────────────────────────────────────────────────────

  /** TokenHolding = Σ tokensReceived over investments whose TGE op CONFIRMED
   *  (recomputed, resume-safe) + the ATA backfill. */
  private async upsertHolding(
    assetId: number,
    investorId: number,
    ataAddress: string,
  ): Promise<void> {
    const ops = await this.prisma.onchainOperation.findMany({
      where: {
        type: OnchainOpType.MINT_TO,
        status: OnchainOpStatus.CONFIRMED,
        assetId,
        userId: investorId,
        investmentId: { not: null },
      },
      select: { payload: true },
    });
    const tokens = ops.reduce(
      (sum, row) =>
        sum + BigInt((row.payload as { amount?: string })?.amount ?? '0'),
      0n,
    );
    if (tokens === 0n) return;
    await this.prisma.tokenHolding.upsert({
      where: { investorId_assetId: { investorId, assetId } },
      create: { investorId, assetId, tokens, solanaATAAddress: ataAddress },
      update: { tokens, solanaATAAddress: ataAddress },
    });
  }

  private async confirmedTotals(
    assetId: number,
  ): Promise<{ issued: bigint; reserved: bigint }> {
    const ops = await this.prisma.onchainOperation.findMany({
      where: {
        type: OnchainOpType.MINT_TO,
        status: OnchainOpStatus.CONFIRMED,
        assetId,
      },
      select: { payload: true, investmentId: true },
    });
    let issued = 0n;
    let reserved = 0n;
    for (const op of ops) {
      const amount = BigInt((op.payload as { amount?: string })?.amount ?? '0');
      if (op.investmentId) issued += amount;
      else reserved += amount;
    }
    return { issued, reserved };
  }

  private async summarize(
    assetId: number,
    tgeEventId: number,
    mintAddress: string,
  ): Promise<TgeRunSummary> {
    const [tge, totals, investorCount, failed] = await Promise.all([
      this.prisma.tGEEvent.findUnique({ where: { id: tgeEventId } }),
      this.confirmedTotals(assetId),
      this.prisma.onchainOperation
        .findMany({
          where: {
            type: OnchainOpType.MINT_TO,
            status: OnchainOpStatus.CONFIRMED,
            assetId,
            investmentId: { not: null },
          },
          select: { userId: true },
          distinct: ['userId'],
        })
        .then((rows) => rows.length),
      this.prisma.onchainOperation.count({
        where: { assetId, status: OnchainOpStatus.FAILED },
      }),
    ]);
    return {
      assetId,
      tgeEventId,
      status: tge?.status ?? TgeStatus.FAILED,
      mintAddress,
      investorCount,
      tokensIssued: Number(totals.issued),
      reservedEarmark: Number(totals.reserved),
      opsFailed: failed,
    };
  }
}
