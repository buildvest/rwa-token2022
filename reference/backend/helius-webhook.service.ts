/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotificationType, OnchainOpStatus } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  SOLANA_PROVIDER,
  SolanaProviderInterface,
} from './interfaces/solana-provider.interface';

/** One entry of a Helius enhanced-webhook POST (array payload). Only the
 *  signature is trusted enough to act on — and only after re-fetching. */
export interface HeliusWebhookTx {
  signature?: string;
  type?: string;
  description?: string;
}

const DEDUPE_ENDPOINT = 'webhooks/helius';

/**
 * Helius webhook processing (T5.5g, spec §H — the P1.7 arm for the token
 * rail, with its documented caveat: **Helius does not sign payloads**, so
 * authentication is the shared `authHeader` secret checked in the controller,
 * every payload is treated as a HINT (tx re-fetched by signature before any
 * action), and processing is idempotent on the signature.
 *
 * Two jobs:
 *  1. FAST-CONFIRM: a signature matching an OnchainOperation in
 *     PENDING/SUBMITTED confirms it (+ feeLamports for §E metering).
 *  2. ANOMALY ALARM (spec §H's inverted invariant): every legitimate tx on
 *     our address set originates from us — a signature matching NO operation
 *     is by definition unauthorised → ComplianceAlert + SUPERADMIN alert.
 */
@Injectable()
export class HeliusWebhookService {
  private readonly logger = new Logger(HeliusWebhookService.name);

  /**
   * Platform ops are persisted right AFTER the RPC send confirms, and Helius
   * can observe finality FIRST (the gas-drip webhook beat the local insert by
   * ~1s, observed live 2026-07-27). Before alarming, wait this long and
   * re-check so the race never cries wolf. Tests set this to 0.
   */
  private anomalyGraceMs = 8_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  async processBatch(
    transactions: HeliusWebhookTx[],
  ): Promise<{ processed: number; deduped: number; anomalies: number }> {
    let processed = 0;
    let deduped = 0;
    let anomalies = 0;
    for (const tx of transactions) {
      const signature = tx.signature;
      if (!signature) continue;

      // Idempotency: providers retry webhooks — the same signature must be a
      // no-op the second time (P1.7). Reuses the shared IdempotencyKey store.
      try {
        await this.prisma.idempotencyKey.create({
          data: { endpoint: DEDUPE_ENDPOINT, key: signature },
        });
      } catch {
        deduped += 1; // unique(endpoint,key) violation ⇒ already processed
        continue;
      }

      try {
        const anomaly = await this.processSignature(signature);
        processed += 1;
        if (anomaly) anomalies += 1;
      } catch (error) {
        this.logger.error(
          `Helius webhook processing failed for ${signature}: ${(error as Error)?.message}`,
        );
      }
    }
    return { processed, deduped, anomalies };
  }

  /** Returns true when the signature was an anomaly. */
  private async processSignature(signature: string): Promise<boolean> {
    // The payload is a hint — verify the tx actually exists on-chain first.
    const meta = await this.solanaProvider.getTransactionMeta(signature);
    if (!meta.exists) {
      this.logger.warn(
        `Helius webhook carried unknown/uncomfirmable signature ${signature} — ignored (not on-chain)`,
      );
      return false;
    }

    let op = await this.prisma.onchainOperation.findFirst({
      where: { signature },
    });
    if (!op && this.anomalyGraceMs > 0) {
      // Grace re-check: our own just-sent op may not be persisted yet.
      await new Promise((resolve) => setTimeout(resolve, this.anomalyGraceMs));
      op = await this.prisma.onchainOperation.findFirst({
        where: { signature },
      });
    }
    if (op) {
      // FAST-CONFIRM + fee metering. Already-CONFIRMED ops just gain the fee
      // if it was missing.
      await this.prisma.onchainOperation.update({
        where: { id: op.id },
        data: {
          ...(op.status === OnchainOpStatus.PENDING ||
          op.status === OnchainOpStatus.SUBMITTED
            ? { status: OnchainOpStatus.CONFIRMED, confirmedAt: new Date() }
            : {}),
          ...(op.feeLamports == null && meta.feeLamports != null
            ? { feeLamports: meta.feeLamports }
            : {}),
        },
      });
      return false;
    }

    // No matching operation ⇒ unauthorised movement on our address set.
    this.logger.error(
      `ANOMALY: on-chain tx ${signature} touches platform addresses but matches no OnchainOperation`,
    );
    await this.prisma.complianceAlert.create({
      data: {
        severity: 'CRITICAL',
        title: 'Unrecognised on-chain transaction on platform addresses',
        description: `Signature ${signature} was observed by the Helius webhook on the platform address set but matches no OnchainOperation. All legitimate token-rail transactions originate from the platform — investigate immediately (possible key compromise; consider freeze-all + rotation, runbook spec §I.6).`,
        entityType: 'ONCHAIN_TX',
      },
    });
    const admins = await this.prisma.user.findMany({
      where: { role: 'SUPERADMIN' },
      select: { id: true },
    });
    await Promise.all(
      admins.map((a) =>
        this.notificationsService
          .create({
            userId: a.id,
            type: NotificationType.SYSTEM_ALERT,
            title: 'CRITICAL: unrecognised on-chain transaction',
            body: `An on-chain transaction (${signature.slice(0, 16)}…) touched platform token addresses without a matching platform operation. Investigate immediately.`,
            metadata: { event: 'ONCHAIN_ANOMALY', signature },
          })
          .catch(() => undefined),
      ),
    );
    return true;
  }
}
