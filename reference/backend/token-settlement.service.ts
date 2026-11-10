/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  OnchainOpStatus,
  OnchainOpType,
  SolanaKeyPurpose,
} from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditLogService } from '@/modules/audit-log/audit-log.service';
import {
  SOLANA_PROVIDER,
  SolanaProviderInterface,
  SolanaSigners,
} from './interfaces/solana-provider.interface';
import { SigningService } from './signing/signing.service';
import { expectedNetOnAta } from './ata-recovery.util';
import { isRealSolanaAddress } from './solana-address.util';

export interface TradeTokenLegResult {
  signature: string | null; // null when recovered-by-balance-check
  sourceAta: string;
  destinationAta: string;
}

/**
 * Secondary-trade token leg (T5.5f, spec §F). The on-chain seller→buyer
 * transfer sequenced INSIDE the Blnk inflight window by the caller
 * (secondary-market.service): cash commits only after this confirms; a
 * failure here voids the cash reserve and fails the trade. Supply-neutral —
 * NO supply-ledger writes (§J); the cap table + chain carry who-owns-what.
 *
 * Token-before-commit ordering is deliberate (spec §F): a committed cash leg
 * with a failed token leg is a refund problem; a confirmed token leg with a
 * voided cash leg is a platform-signed reversal — strictly cheaper to unwind
 * on the side we fully control.
 */
@Injectable()
export class TokenSettlementService {
  private readonly logger = new Logger(TokenSettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly signingService: SigningService,
    private readonly auditLogService: AuditLogService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  /** Lets the secondary-market service branch mock/live without provider knowledge. */
  isLive(): boolean {
    return this.solanaProvider.isLive();
  }

  /**
   * Execute the trade's on-chain transfer. Idempotent (`trade_transfer_{id}`);
   * crash-recoverable by buyer-ATA balance check (never re-transfers); throws
   * on failure with the op parked FAILED — the caller voids the cash reserve.
   */
  async settleTradeTokenLeg(params: {
    tradeId: number;
    assetId: number;
    sellerId: number;
    buyerId: number;
    amount: bigint;
    actorUserId: number;
  }): Promise<TradeTokenLegResult> {
    const asset = await this.prisma.asset.findUnique({
      where: { id: params.assetId },
      select: { solanaMintAddress: true },
    });
    const mintAddress = asset?.solanaMintAddress;
    if (!mintAddress || !isRealSolanaAddress(mintAddress)) {
      // Live trading of a never-TGE'd asset must refuse loudly — there is no
      // real mint to move (listings exist only against TokenHolding rows, so
      // this is a config/lifecycle error, not a user one).
      throw new ServiceUnavailableException(
        `Asset ${params.assetId} has no on-chain mint (TGE not run) — live trade token leg impossible`,
      );
    }

    const idempotencyKey = `trade_transfer_${params.tradeId}`;
    const op = await this.prisma.onchainOperation.upsert({
      where: { idempotencyKey },
      create: {
        type: OnchainOpType.TRANSFER,
        idempotencyKey,
        assetId: params.assetId,
        userId: params.buyerId,
        tradeId: params.tradeId,
        payload: { amount: params.amount.toString(), mintAddress },
      },
      update: {},
    });
    if (op.status === OnchainOpStatus.CONFIRMED) {
      const payload = op.payload as {
        sourceAta?: string;
        destinationAta?: string;
      };
      return {
        signature: op.signature,
        sourceAta: payload.sourceAta ?? '',
        destinationAta: payload.destinationAta ?? '',
      };
    }

    // Seller key must already exist (tokens only ever land via TGE/claim,
    // which provisions it); buyer key is created on first purchase.
    const sellerKey = await this.prisma.solanaKey.findFirst({
      where: {
        purpose: SolanaKeyPurpose.INVESTOR,
        userId: params.sellerId,
        status: 'ACTIVE',
      },
      select: { id: true, publicKey: true },
    });
    if (!sellerKey) {
      throw new ServiceUnavailableException(
        `Seller ${params.sellerId} has no token wallet — cannot hold the tokens being sold`,
      );
    }
    const buyerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.INVESTOR,
      { userId: params.buyerId },
    );
    const feePayerKey = await this.signingService.ensureKey(
      SolanaKeyPurpose.FEE_PAYER,
    );

    try {
      const result = await this.signingService.withAuthoritySession(
        {
          assetId: params.assetId,
          purposes: [SolanaKeyPurpose.FREEZE_AUTHORITY],
          actorUserId: params.actorUserId,
          reason: `secondary trade ${params.tradeId} settlement (buyer ATA admission)`,
        },
        (authorities) =>
          this.signingService.withKeypair(feePayerKey.id, (feePayer) =>
            this.signingService.withKeypair(
              sellerKey.id,
              async (sellerOwner): Promise<TradeTokenLegResult> => {
                const signers: SolanaSigners = {
                  feePayer,
                  freezeAuthority: authorities.get(
                    SolanaKeyPurpose.FREEZE_AUTHORITY,
                  ),
                  sourceOwner: sellerOwner,
                };
                // Buyer ATA create+thaw = on-chain allowlist admission (the
                // buyer passed the app-layer KYC gate to reach acceptOffer).
                const { ataAddress: buyerAta } =
                  await this.solanaProvider.ensureThawedAta({
                    mintAddress,
                    ownerAddress: buyerKey.publicKey,
                    signers,
                  });
                const { ataAddress: sellerAta } =
                  await this.solanaProvider.ensureThawedAta({
                    mintAddress,
                    ownerAddress: sellerKey.publicKey,
                    signers,
                  });

                // Crash recovery: prior run's transfer landed but the op row
                // wasn't updated → confirm WITHOUT re-transferring.
                if (
                  op.attempts > 0 &&
                  (await this.landedOnAta(buyerAta, params.amount))
                ) {
                  await this.prisma.onchainOperation.update({
                    where: { id: op.id },
                    data: {
                      status: OnchainOpStatus.CONFIRMED,
                      error: 'recovered-by-balance-check (signature unknown)',
                      confirmedAt: new Date(),
                      payload: {
                        amount: params.amount.toString(),
                        mintAddress,
                        sourceAta: sellerAta,
                        destinationAta: buyerAta,
                      },
                    },
                  });
                  return {
                    signature: null,
                    sourceAta: sellerAta,
                    destinationAta: buyerAta,
                  };
                }

                const { signature } = await this.solanaProvider.transferTokens({
                  mintAddress,
                  sourceAta: sellerAta,
                  destinationAta: buyerAta,
                  sourceOwner: sellerKey.publicKey,
                  amount: params.amount,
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
                      amount: params.amount.toString(),
                      mintAddress,
                      sourceAta: sellerAta,
                      destinationAta: buyerAta,
                    },
                  },
                });
                return {
                  signature,
                  sourceAta: sellerAta,
                  destinationAta: buyerAta,
                };
              },
            ),
          ),
      );

      await this.auditLogService.create({
        userId: params.actorUserId,
        action: 'TOKENIZATION:TRADE_SETTLED',
        entityType: 'SECONDARY_TRADE',
        entityId: params.tradeId,
        details: {
          assetId: params.assetId,
          tokens: params.amount.toString(),
          signature: result.signature,
          idempotencyKey,
        },
      });
      this.logger.log(
        `Trade ${params.tradeId}: token leg settled (${params.amount} tokens seller ${params.sellerId} → buyer ${params.buyerId})`,
      );
      return result;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.error(`Trade ${params.tradeId} token leg failed: ${message}`);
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

  /** Landed-check via the shared netted rule (see ata-recovery.util). */
  private async landedOnAta(ata: string, amount: bigint): Promise<boolean> {
    const expected = await expectedNetOnAta(this.prisma, ata);
    const actual = await this.solanaProvider.getTokenBalance(ata);
    return actual >= expected + amount;
  }
}
