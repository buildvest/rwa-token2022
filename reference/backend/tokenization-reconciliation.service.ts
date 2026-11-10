/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotificationType, TgeStatus } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  SOLANA_PROVIDER,
  SolanaProviderInterface,
} from './interfaces/solana-provider.interface';
import { SupplyLedgerService } from './supply-ledger.service';

export interface AssetReconciliationReport {
  assetId: number;
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/**
 * The four-way token reconciliation sweep (T5.5g, spec §H/§J — extends the
 * P0.5 harness to the token rail). Per TGE-completed asset, cross-checks four
 * independent records:
 *
 *   1. on-chain mint supply                (Solana — authoritative for tokens)
 *   2. the non-cash supply ledger          (Blnk `ldg_token_supply`)
 *   3. Σ TokenHolding                      (Postgres cap table — app reads)
 *   4. Σ issued entitlements               (Investments with tokensIssuedAt)
 *
 * plus the per-holder ATA-vs-TokenHolding pass (refreshing `onChainTokens` /
 * `lastReconciledAt`) and the reserved-holding invariant (reserved bucket ==
 * Σ un-released, un-burned allocations). Drift is ALERTED (ComplianceAlert +
 * SUPERADMIN SYSTEM_ALERT), never auto-corrected — the spec's §L rule.
 */
@Injectable()
export class TokenizationReconciliationService {
  private readonly logger = new Logger(TokenizationReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supplyLedgerService: SupplyLedgerService,
    private readonly notificationsService: NotificationsService,
    @Inject(SOLANA_PROVIDER)
    private readonly solanaProvider: SolanaProviderInterface,
  ) {}

  /** Sweep every TGE-completed asset (cron; live only). */
  async sweepAll(): Promise<AssetReconciliationReport[]> {
    if (!this.solanaProvider.isLive()) return [];
    const events = await this.prisma.tGEEvent.findMany({
      where: { status: TgeStatus.COMPLETED },
      select: { assetId: true },
    });
    const reports: AssetReconciliationReport[] = [];
    for (const { assetId } of events) {
      try {
        reports.push(await this.sweepAsset(assetId));
      } catch (error) {
        this.logger.error(
          `Reconciliation sweep failed for asset ${assetId}: ${(error as Error)?.message}`,
        );
      }
    }
    return reports;
  }

  async sweepAsset(assetId: number): Promise<AssetReconciliationReport> {
    const checks: AssetReconciliationReport['checks'] = [];
    const add = (name: string, ok: boolean, detail: string) => {
      checks.push({ name, ok, detail });
    };

    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { solanaMintAddress: true },
    });
    if (!asset || asset.solanaMintAddress.startsWith('mint_')) {
      return {
        assetId,
        ok: false,
        checks: [{ name: 'mint', ok: false, detail: 'no on-chain mint' }],
      };
    }

    // The four records.
    const [supply, ledger, holdings, entitlements] = await Promise.all([
      this.solanaProvider.getMintSupply(asset.solanaMintAddress),
      this.supplyLedgerService.getSupplyState(assetId),
      this.prisma.tokenHolding.findMany({ where: { assetId } }),
      this.prisma.investment.aggregate({
        _sum: { tokensReceived: true },
        where: { assetId, status: 'CONFIRMED', tokensIssuedAt: { not: null } },
      }),
    ]);
    const holdingSum = holdings.reduce((s, h) => s + h.tokens, 0n);

    // 1) chain supply == ledger (issued + reserved). Burns already left both.
    add(
      'supply == ledger issued+reserved',
      supply === ledger.issued + ledger.reserved,
      `chain=${supply} ledger=${ledger.issued + ledger.reserved}`,
    );
    // 2) ledger issued == Σ TokenHolding (transfers are supply-neutral; claims
    //    move reserved→issued in both records; redemption burns decrement both).
    add(
      'ledger issued == Σ TokenHolding',
      ledger.issued === holdingSum,
      `ledger=${ledger.issued} holdings=${holdingSum}`,
    );
    // 3) |unissued| == total ever minted == issued + reserved + burned.
    add(
      '|unissued| == issued+reserved+burned',
      -ledger.unissued === ledger.issued + ledger.reserved + ledger.burned,
      `unissued=${ledger.unissued} rhs=${ledger.issued + ledger.reserved + ledger.burned}`,
    );
    // 4) reserved bucket == Σ un-released, un-burned reserved allocations.
    //    (RESERVED/ACCEPTED, plus CONVERTED whose claim has not released yet.)
    const reservedPas = await this.prisma.preAllocation.findMany({
      where: { assetId, status: { in: ['RESERVED', 'ACCEPTED', 'CONVERTED'] } },
      select: { id: true, allocatedTokens: true, status: true },
    });
    let reservedExpected = 0n;
    for (const pa of reservedPas) {
      if (pa.status !== 'CONVERTED') {
        reservedExpected += pa.allocatedTokens;
        continue;
      }
      const released = await this.prisma.onchainOperation.findUnique({
        where: { idempotencyKey: `claim_release_${pa.id}` },
        select: { status: true },
      });
      if (released?.status !== 'CONFIRMED')
        reservedExpected += pa.allocatedTokens;
    }
    add(
      'ledger reserved == Σ outstanding allocations',
      ledger.reserved === reservedExpected,
      `ledger=${ledger.reserved} expected=${reservedExpected}`,
    );
    // 5) entitlements: every issued CONFIRMED investment is in the cap table.
    add(
      'Σ issued entitlements == Σ TokenHolding',
      (entitlements._sum.tokensReceived ?? 0n) === holdingSum,
      `entitlements=${entitlements._sum.tokensReceived ?? 0n} holdings=${holdingSum}`,
    );

    // Per-holder ATA pass — refresh onChainTokens/lastReconciledAt.
    for (const holding of holdings) {
      if (!holding.solanaATAAddress) {
        add(
          `holder ${holding.investorId} ATA`,
          false,
          'TokenHolding has no solanaATAAddress',
        );
        continue;
      }
      const onChain = await this.solanaProvider.getTokenBalance(
        holding.solanaATAAddress,
      );
      await this.prisma.tokenHolding.update({
        where: { id: holding.id },
        data: { onChainTokens: onChain, lastReconciledAt: new Date() },
      });
      add(
        `holder ${holding.investorId} ATA == TokenHolding`,
        onChain === holding.tokens,
        `chain=${onChain} holding=${holding.tokens}`,
      );
    }

    const failed = checks.filter((c) => !c.ok);
    const report = { assetId, ok: failed.length === 0, checks };
    if (failed.length > 0) {
      await this.raiseDriftAlert(assetId, failed);
    }
    this.logger.log(
      `Token reconciliation asset ${assetId}: ${report.ok ? 'OK' : `${failed.length} DRIFT(S)`}`,
    );
    return report;
  }

  private async raiseDriftAlert(
    assetId: number,
    failed: AssetReconciliationReport['checks'],
  ): Promise<void> {
    const description = failed.map((c) => `${c.name}: ${c.detail}`).join('\n');
    await this.prisma.complianceAlert.create({
      data: {
        severity: 'HIGH',
        title: `Token reconciliation drift (asset ${assetId})`,
        description,
        entityType: 'ASSET',
        entityId: assetId,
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
            title: `Token reconciliation drift — asset ${assetId}`,
            body: `${failed.length} token-rail invariant(s) failed reconciliation. Review the compliance alert; drift is never auto-corrected.`,
            metadata: { event: 'TOKEN_RECONCILIATION_DRIFT', assetId },
          })
          .catch(() => undefined),
      ),
    );
  }
}
