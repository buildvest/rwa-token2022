/**
 * Rent-recovery batching — **measured on devnet, not estimated**.
 *
 * Each closed account costs a fixed 135 bytes of a 1232-byte transaction: 32
 * for the ATA, 32 for its owner's public key, 64 for that owner's signature,
 * and ~7 for the instruction itself, on top of ~166 bytes of message overhead.
 * So `(1232 - 166) / 135 = 7`, and devnet agrees exactly — 7 accounts
 * serialise to 1111 bytes and land; 8 come to **1246 > 1232** and are refused.
 *
 * Anything that adds bytes to these transactions (a compute-budget /
 * priority-fee instruction is the likely one) costs headroom, so the default
 * keeps one account of margin.
 */
export const SOLANA_TX_MAX_BYTES = 1232;
export const CLOSE_TX_OVERHEAD_BYTES = 166;
export const CLOSE_BYTES_PER_ACCOUNT = 135;
export const MAX_CLOSE_BATCH = Math.floor(
  (SOLANA_TX_MAX_BYTES - CLOSE_TX_OVERHEAD_BYTES) / CLOSE_BYTES_PER_ACCOUNT,
); // 7
export const DEFAULT_CLOSE_BATCH = MAX_CLOSE_BATCH - 1; // 6

/** Rough serialised size of a close-accounts transaction. */
export function estimateCloseTxBytes(accounts: number): number {
  return CLOSE_TX_OVERHEAD_BYTES + CLOSE_BYTES_PER_ACCOUNT * accounts;
}

export function clampBatchSize(requested?: number): number {
  return Math.max(1, Math.min(requested ?? DEFAULT_CLOSE_BATCH, MAX_CLOSE_BATCH));
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * RPC failures worth retrying. Deliberately narrow: a chain-level refusal is
 * an answer, and retrying it just spends fees to hear the same thing again.
 */
export const TRANSIENT_SEND_ERROR =
  /blockhash not found|block height exceeded|429|too many requests|timed? ?out|socket hang up|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|503|502|service unavailable|failed to (get|fetch) (recent blockhash|info about account)|fetch failed|network error|node is behind|unable to verify the first certificate|certificate|EPROTO|ECONNREFUSED/i;

/**
 * Retry a send through transient RPC failures. Not defensive padding: devnet
 * produced `Blockhash not found` on the first long run, and a 500-holder asset
 * takes ~72 close transactions.
 *
 * A send that landed but whose confirmation was lost fails its retry (the
 * account is already gone) and is reported as failed — a pessimistic report,
 * never a loss: the idempotent re-run sees the account missing and says so.
 */
export async function withSendRetry<T>(
  fn: () => Promise<T>,
  opts: {
    attempts?: number;
    baseDelayMs?: number;
    onRetry?: (attempt: number, error: unknown) => void;
  } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1_000;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_SEND_ERROR.test(message) || attempt === attempts) break;
      opts.onRetry?.(attempt, error);
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}
