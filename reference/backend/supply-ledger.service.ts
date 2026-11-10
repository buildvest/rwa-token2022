/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { BlnkClient } from '@common/services/blnk.client';
import { BlnkBootstrapService } from '@/modules/wallets/blnk-bootstrap.service';

/**
 * Non-cash per-asset token-supply ledger (spec §J / ASSET_WALLET.md §5, W6).
 *
 * One Blnk ledger `ldg_token_supply`; per asset, four balances in the
 * synthetic non-cash currency `TKN_{assetId}` — structurally impossible to mix
 * into the NGN/USDC cash ledgers (platform money rule):
 *
 *   unissued  — supply authority not yet exercised (source, overdraft-style)
 *   issued    — minted to investor ATAs (TGE + claim releases)
 *   reserved  — minted to the RESERVED_HOLDING wallet for un-converted
 *               PreAllocations (decision 2: mint-to-holding)
 *   burned    — expiry burns + redemption burns
 *
 * Units are WHOLE TOKENS (precision 1 — decimals-0 mints), never cash.
 * Post-TGE nothing touches `unissued` again — the fixed-supply guarantee is
 * encoded in the ledger itself; the T5.5g sweep alerts on any violation.
 */
export type SupplyBucket = 'unissued' | 'issued' | 'reserved' | 'burned';

const SUPPLY_LEDGER_KEY = 'ldg_token_supply';
const BUCKETS: SupplyBucket[] = ['unissued', 'issued', 'reserved', 'burned'];

const balanceKey = (assetId: number, bucket: SupplyBucket) =>
  `token_supply_${bucket}_${assetId}`;
const tokenCurrency = (assetId: number) => `TKN_${assetId}`;

@Injectable()
export class SupplyLedgerService {
  private readonly logger = new Logger(SupplyLedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly blnkClient: BlnkClient,
    private readonly blnkBootstrapService: BlnkBootstrapService,
  ) {}

  /**
   * Idempotently create the asset's four supply balances (all opening at 0 —
   * "opens balanced"). Reuses the bootstrap ensure/persist machinery, so a
   * re-run or a Blnk hiccup recovers exactly like the cash system balances do.
   */
  async openAssetSupplyLedger(assetId: number): Promise<void> {
    await this.blnkBootstrapService.ensureLedger(SUPPLY_LEDGER_KEY);
    for (const bucket of BUCKETS) {
      await this.blnkBootstrapService.ensureSystemBalance({
        key: balanceKey(assetId, bucket),
        ledgerKey: SUPPLY_LEDGER_KEY,
        currency: tokenCurrency(assetId),
      });
    }
    this.logger.log(`Supply ledger open for asset ${assetId} (4 buckets, 0)`);
  }

  /**
   * Record a supply movement in whole tokens. Legal moves (spec §J):
   *   TGE investor mint:  unissued → issued
   *   TGE reserved mint:  unissued → reserved
   *   claim release:      reserved → issued   (on-chain transfer, no mint)
   *   expiry burn:        reserved → burned
   *   redemption burn:    issued   → burned
   * Only `unissued` may overdraft (it is the source of all supply).
   */
  async recordMove(params: {
    assetId: number;
    from: SupplyBucket;
    to: SupplyBucket;
    tokens: bigint;
    reference?: string;
    description?: string;
    metaData?: Record<string, unknown>;
  }): Promise<void> {
    if (params.tokens <= 0n) return;
    const source = await this.blnkBootstrapService.getSystemBalanceId(
      balanceKey(params.assetId, params.from),
    );
    const destination = await this.blnkBootstrapService.getSystemBalanceId(
      balanceKey(params.assetId, params.to),
    );
    await this.blnkClient.recordTransaction({
      amount: Number(params.tokens),
      precision: 1, // WHOLE token units — decimals-0 mints, not cash
      reference:
        params.reference ??
        `tkn_${params.assetId}_${params.from}_${params.to}_${randomUUID()}`,
      currency: tokenCurrency(params.assetId),
      source,
      destination,
      description:
        params.description ??
        `Token supply ${params.from} → ${params.to} (asset ${params.assetId})`,
      // `unissued` is the supply source: it goes negative by exactly the
      // minted amount (its |balance| == total ever minted).
      allow_overdraft: params.from === 'unissued',
      metaData: {
        type: 'token_supply_move',
        assetId: params.assetId,
        from: params.from,
        to: params.to,
        ...params.metaData,
      },
    });
  }

  /** Current bucket balances in whole tokens (reconciliation reads, T5.5g). */
  async getSupplyState(assetId: number): Promise<Record<SupplyBucket, bigint>> {
    const state = {} as Record<SupplyBucket, bigint>;
    for (const bucket of BUCKETS) {
      const row = await this.prisma.blnkSystemBalance.findUnique({
        where: { key: balanceKey(assetId, bucket) },
      });
      if (!row) {
        state[bucket] = 0n;
        continue;
      }
      const balance = await this.blnkClient.getBalance(row.blnkBalanceId);
      state[bucket] = BigInt(Math.round(Number(balance?.balance ?? 0)));
    }
    return state;
  }
}
