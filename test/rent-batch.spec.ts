import {
  DEFAULT_CLOSE_BATCH,
  MAX_CLOSE_BATCH,
  SOLANA_TX_MAX_BYTES,
  chunk,
  clampBatchSize,
  estimateCloseTxBytes,
  withSendRetry,
} from '../src/utils/rent-batch';

describe('rent-recovery batching', () => {
  it('matches the devnet measurement: 7 fits (1111 B), 8 does not (1246 B)', () => {
    expect(MAX_CLOSE_BATCH).toBe(7);
    expect(DEFAULT_CLOSE_BATCH).toBe(6);
    expect(estimateCloseTxBytes(7)).toBe(1111);
    expect(estimateCloseTxBytes(8)).toBe(1246);
    expect(estimateCloseTxBytes(MAX_CLOSE_BATCH)).toBeLessThanOrEqual(SOLANA_TX_MAX_BYTES);
    expect(estimateCloseTxBytes(MAX_CLOSE_BATCH + 1)).toBeGreaterThan(SOLANA_TX_MAX_BYTES);
  });

  it('clamps requested batch sizes into [1, MAX]', () => {
    expect(clampBatchSize()).toBe(6);
    expect(clampBatchSize(0)).toBe(1);
    expect(clampBatchSize(50)).toBe(7);
    expect(clampBatchSize(3)).toBe(3);
  });

  it('chunks a 500-holder asset into ~84 transactions at the default size', () => {
    const batches = chunk(Array.from({ length: 500 }, (_, i) => i), DEFAULT_CLOSE_BATCH);
    expect(batches).toHaveLength(84);
    expect(batches.flat()).toHaveLength(500);
    expect(Math.max(...batches.map((b) => b.length))).toBe(DEFAULT_CLOSE_BATCH);
  });
});

describe('withSendRetry', () => {
  it('retries transient RPC failures, then succeeds', async () => {
    const fn = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(new Error('Blockhash not found'))
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValue('sig');
    const onRetry = jest.fn();
    await expect(withSendRetry(fn, { baseDelayMs: 1, onRetry })).resolves.toBe('sig');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('does not retry a chain-level refusal', async () => {
    const fn = jest.fn<Promise<string>, []>().mockRejectedValue(new Error('custom program error: 0x11 (account frozen)'));
    await expect(withSendRetry(fn, { baseDelayMs: 1 })).rejects.toThrow(/frozen/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up after the attempt budget', async () => {
    const fn = jest.fn<Promise<string>, []>().mockRejectedValue(new Error('socket hang up'));
    await expect(withSendRetry(fn, { attempts: 2, baseDelayMs: 1 })).rejects.toThrow(/hang up/);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
