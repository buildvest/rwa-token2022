import { CircleTokenInfo } from './circle-provider.interface';

/**
 * The decision rules BuildVest applies to Circle `transactions.inbound`
 * webhooks before any stablecoin is credited to an investor's cash ledger.
 * Extracted as pure functions from the production `WalletService`
 * (`handleCircleWebhook` / `creditCircleInboundDeposit` / `rejectNonEurcToken`,
 * see `reference/circle/backend/circle-inbound.extract.ts`); the persistence,
 * ledger posting and alerting around them are platform-internal.
 *
 * Every rule fails closed — when in doubt, nothing is credited:
 *  1. only terminal states (`COMPLETE` / `CONFIRMED`) credit;
 *  2. USDC wallets credit only a token that resolves to `USDC` (Circle also
 *     notifies for native SOL, e.g. the Gas Station drip);
 *  3. EURC wallets on Arc credit only symbol `EURC` **and** the configured
 *     contract address — anyone can deploy a token called "EURC";
 *  4. one credit per Circle transaction id, independent of notification id;
 *  5. amounts the ledger cannot represent exactly are refused visibly.
 */

export type CircleNotificationRoute = 'ping' | 'inbound' | 'outbound' | 'ignored';

export interface CircleNotificationEnvelope {
  notificationId?: string;
  notificationType?: string;
  notification?: Record<string, any>;
}

/** Route a v2 envelope. Pings (no id, e.g. `webhooks.test`) are acknowledged so Circle accepts the endpoint. */
export function routeCircleNotification(payload: CircleNotificationEnvelope | null | undefined): CircleNotificationRoute {
  if (!payload?.notificationId) return 'ping';
  if (!payload.notification) return 'ignored';
  if (payload.notificationType === 'transactions.inbound') return 'inbound';
  if (payload.notificationType === 'transactions.outbound') return 'outbound';
  return 'ignored';
}

export const TERMINAL_SUCCESS_STATES = ['COMPLETE', 'CONFIRMED'] as const;

export type InboundDecision =
  | { action: 'ignore'; reason: string }
  | {
      action: 'credit' | 'refuse';
      currency: 'USDC' | 'EURC';
      walletId: string;
      amount: number;
      /** Idempotency key: credit once per Circle transaction id. */
      dedupeKey: string;
      reference: string;
      reason?: string;
    };

export interface InboundContext {
  /** Currency of the investor wallet the Circle `walletId` maps to. */
  walletCurrency: 'USDC' | 'EURC';
  resolveToken(tokenId: string): Promise<CircleTokenInfo | null>;
  /** Configured EURC contract on Arc (e.g. the ARC-TESTNET EURC address). */
  eurcTokenAddress?: string;
  /** Ledger precision for the cash balance (BuildVest books stablecoins at 2dp). */
  ledgerDecimals?: number;
}

export async function evaluateCircleInbound(
  tx: Record<string, any>,
  ctx: InboundContext,
): Promise<InboundDecision> {
  const state = String(tx.state ?? '').toUpperCase();
  if (!(TERMINAL_SUCCESS_STATES as readonly string[]).includes(state)) {
    return { action: 'ignore', reason: `non-terminal state ${state}` };
  }

  const walletId = tx.walletId ? String(tx.walletId) : null;
  if (!walletId) return { action: 'ignore', reason: 'no walletId' };

  const tokenId = tx.tokenId ? String(tx.tokenId) : null;
  if (ctx.walletCurrency === 'EURC') {
    const expected = (ctx.eurcTokenAddress ?? '').toLowerCase();
    const token = tokenId ? await ctx.resolveToken(tokenId) : null;
    const isEurc =
      !!token &&
      token.symbol.toUpperCase() === 'EURC' &&
      !!expected &&
      (token.tokenAddress ?? '').toLowerCase() === expected;
    if (!isEurc) {
      return { action: 'ignore', reason: `non-EURC token ${token?.symbol ?? 'unresolved'}` };
    }
  } else if (tokenId) {
    const token = await ctx.resolveToken(tokenId);
    if ((token?.symbol ?? '').toUpperCase() !== 'USDC') {
      return { action: 'ignore', reason: `non-USDC token ${token?.symbol ?? 'unresolved'}` };
    }
  }

  const amounts = Array.isArray(tx.amounts) ? tx.amounts : [];
  const amount = Number(amounts[0] ?? tx.amount ?? 0);
  if (!(amount > 0)) return { action: 'ignore', reason: 'invalid amount' };

  const txId = tx.id ? String(tx.id) : `${walletId}:${amount}`;
  const base = {
    currency: ctx.walletCurrency,
    walletId,
    amount,
    dedupeKey: `inbound:${txId}`,
    reference: `circle_inflow_${txId}`,
  };

  const scale = 10 ** (ctx.ledgerDecimals ?? 2);
  const units = amount * scale;
  if (Math.abs(units - Math.round(units)) > 1e-9) {
    return {
      action: 'refuse',
      ...base,
      reason: `amount is below the ${ctx.walletCurrency} ledger precision (${ctx.ledgerDecimals ?? 2} decimal places)`,
    };
  }
  return { action: 'credit', ...base };
}
