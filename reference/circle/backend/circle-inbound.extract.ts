/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/modules/wallets/wallets.service.ts).
 * Shown for review only; NOT compiled in this repository. It depends on
 * the Prisma schema, the cash-ledger client and alerting modules (not published).
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

// Methods extracted from WalletService (src/modules/wallets/wallets.service.ts).
// Outbound settlement, system-wallet revenue booking and ledger posting are elided.

export class WalletService {
  /**
   * Circle USDC webhook (T4.2b). Handles the Circle v2 notification envelope
   * `{ notificationId, notificationType, notification, ... }` (ECDSA-signed,
   * verified by `WebhookSignatureGuard`; confirmed live to be this direct format,
   * not SNS-wrapped).
   *
   * `transactions.inbound` at a terminal state credits the matching investor USDC
   * wallet 1:1 in Blnk and records a `WalletDeposit`. `transactions.outbound` (the
   * withdrawal/swap leg) is acknowledged here and wired in 4.2c/4.2d. Idempotent on
   * the notification id. Ping/empty bodies (e.g. `webhooks.test`) are acknowledged
   * so Circle can register the endpoint.
   */
  async handleCircleWebhook(payload: {
    notificationId?: string;
    notificationType?: string;
    notification?: Record<string, any>;
  }) {
    const { notificationId, notificationType, notification } = payload ?? {};

    if (!notificationId) {
      // Ping / unclassified — ack so Circle accepts the endpoint.
      return { received: true };
    }

    const first = await isFirstWebhookEvent(
      this.prisma,
      'circle',
      notificationId,
    );
    if (!first) {
      return { received: true, duplicate: true };
    }

    if (notificationType === 'transactions.inbound' && notification) {
      return this.creditCircleInboundDeposit(notification);
    }

    if (notificationType === 'transactions.outbound' && notification) {
      return this.settleCircleOutbound(notification);
    }

    this.logger.debug?.(
      `Circle webhook "${notificationType ?? 'unknown'}" acknowledged — no action`,
    );
    return { received: true };
  }

  /**
   * Credit a confirmed inbound Circle stablecoin transfer 1:1 into Blnk — USDC
   * (Solana) always, EURC (Arc) while `EURC_ARC_ENABLED`. Correlates the
   * destination Circle wallet id → the investor's `UserWallet` (provider
   * CIRCLE, providerRef = walletId) and books against that wallet's currency.
   * No fee on inbound. Idempotent per Circle
   * transaction id (a tx may emit several notifications; we credit once, only at a
   * terminal state).
   */
  private async creditCircleInboundDeposit(tx: Record<string, any>) {
    const state = String(tx.state ?? '').toUpperCase();
    if (!['COMPLETE', 'CONFIRMED'].includes(state)) {
      return { received: true, message: `Ignored non-terminal state ${state}` };
    }

    const walletId = tx.walletId ? String(tx.walletId) : null;
    if (!walletId) {
      this.logger.warn('Circle inbound: no walletId on notification — ignored');
      return { received: true, message: 'No walletId — ignored' };
    }

    // Arrivals into the platform SYSTEM wallet (swap USDC-in / withdrawal
    // fee-sweep) are recorded for revenue reporting — never credited to a user.
    const systemWalletId = this.configService.get<string>(
      'app.providers.circleSystemUsdcWalletId',
    );
    if (systemWalletId && walletId === systemWalletId) {
      return this.recordSystemUsdcInflow(tx);
    }

    // Internal transfer from the system wallet (the NGN→USDC swap credit) — the
    // swap's outbound webhook (settleSwap) already books it; don't re-credit here.
    const systemAddress = this.configService.get<string>(
      'app.providers.circleSystemUsdcWalletAddress',
    );
    if (
      systemAddress &&
      tx.sourceAddress &&
      String(tx.sourceAddress) === systemAddress
    ) {
      return {
        received: true,
        message: 'System-wallet transfer — swap credit',
      };
    }

    const target = await this.resolveCircleInboundTarget(walletId);
    if (!target) {
      return this.alertAdminsUnmatchedCircleInbound(walletId, tx);
    }
    const code = target.wallet.currency.code.toUpperCase();

    // Only USDC may credit the USDC cash ledger. Circle notifies for EVERY
    // inbound transfer on a monitored wallet — including the native-SOL
    // gas-station drip, which was mis-credited as "0.0009 USDC" (observed
    // live 2026-07-27). When the payload names a token, it MUST resolve to
    // USDC — an unresolvable token is NOT credited (fail closed; Circle's
    // multi-state notifications retry, and the dedupe key is not yet
    // recorded here). Payloads without a tokenId (mock provider, legacy
    // envelopes) keep the historical USDC assumption.
    const tokenId = tx.tokenId ? String(tx.tokenId) : null;
    if (code === 'EURC') {
      const rejection = await this.rejectNonEurcToken(tokenId, walletId);
      if (rejection) return rejection;
    } else if (tokenId) {
      const symbol = await this.circleProvider.resolveTokenSymbol(tokenId);
      if ((symbol ?? '').toUpperCase() !== 'USDC') {
        this.logger.warn(
          `Circle inbound: token ${symbol ?? 'UNRESOLVED'} (${tokenId}) on wallet ${walletId} is not USDC — NOT credited`,
        );
        return {
          received: true,
          message: `Non-USDC token ${symbol ?? 'unresolved'} — ignored`,
        };
      }
    }

    const amounts = Array.isArray(tx.amounts) ? tx.amounts : [];
    const amount = Number(amounts[0] ?? tx.amount ?? 0);
    if (!(amount > 0)) {
      return { received: true, message: 'Invalid amount — ignored' };
    }

    // Credit once per Circle transaction id, independent of the envelope dedupe.
    const txId = tx.id ? String(tx.id) : `${walletId}:${amount}`;
    const firstCredit = await isFirstWebhookEvent(
      this.prisma,
      'circle',
      `inbound:${txId}`,
    );
    if (!firstCredit) {
      return { received: true, duplicate: true };
    }

    const reference = `circle_inflow_${txId}`;

    // Blnk books USDC at precision 100 (2dp): a sub-cent amount yields a
    // non-integer precise amount that the worker SILENTLY refuses after
    // QUEUEing (observed live 2026-07-27 — 0.0009 USDC "credited" while the
    // balance stayed untouched). Refuse it ourselves, visibly, without
    // posting ledger junk. (Prod-genesis precision decision:
    // docs/LOCAL_TO_STAGING_TO_PROD.md.)
    const preciseUnits = amount * 100;
    if (Math.abs(preciseUnits - Math.round(preciseUnits)) > 1e-9) {
      return this.recordFailedCircleDeposit({
        target,
        tx,
        txId,
        amount,
        reference,
        reason: `amount is below the ${code} ledger precision (2 decimal places) — the ledger cannot represent it`,
      });
    }

    // … ledger posting (clearing → investor balance), deposit record, AML
    //   screening and investor notification elided — platform-internal …
  }

  /**
   * EURC wallets live on an EVM chain (Arc), where anyone can deploy a token
   * named "EURC" and airdrop it. Credit only the configured EURC contract —
   * a missing or unresolvable token fails closed (Circle retries the webhook).
   * Returns the ignore response, or null when the token is genuine EURC.
   */
  private async rejectNonEurcToken(
    tokenId: string | null,
    walletId: string,
  ): Promise<{ received: true; message: string } | null> {
    const expected = (
      this.configService.get<string>('app.providers.eurcArcTokenAddress') ?? ''
    ).toLowerCase();
    const token = tokenId
      ? await this.circleProvider.resolveToken(tokenId)
      : null;
    const isEurc =
      !!token &&
      token.symbol.toUpperCase() === 'EURC' &&
      !!expected &&
      (token.tokenAddress ?? '').toLowerCase() === expected;
    if (isEurc) return null;
    this.logger.warn(
      `Circle inbound: token ${token?.symbol ?? 'UNRESOLVED'} ` +
        `(${token?.tokenAddress ?? tokenId ?? 'no tokenId'}) on EURC wallet ` +
        `${walletId} is not the configured EURC contract — NOT credited`,
    );
    return {
      received: true,
      message: `Non-EURC token ${token?.symbol ?? 'unresolved'} — ignored`,
    };
  }
}
