import { CircleTokenInfo } from '../src/circle/circle-provider.interface';
import { evaluateCircleInbound, routeCircleNotification } from '../src/circle/inbound-credit-policy';

const EURC = '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a';
const tokens: Record<string, CircleTokenInfo> = {
  usdc: { symbol: 'USDC', tokenAddress: null, blockchain: 'SOL-DEVNET' },
  sol: { symbol: 'SOL', tokenAddress: null, blockchain: 'SOL-DEVNET' },
  eurc: { symbol: 'EURC', tokenAddress: EURC, blockchain: 'ARC-TESTNET' },
  fakeEurc: { symbol: 'EURC', tokenAddress: '0xdeadbeef', blockchain: 'ARC-TESTNET' },
};
const resolveToken = async (id: string) => tokens[id] ?? null;
const usdcCtx = { walletCurrency: 'USDC' as const, resolveToken };
const eurcCtx = { walletCurrency: 'EURC' as const, resolveToken, eurcTokenAddress: EURC.toLowerCase() };
const tx = (over: Record<string, unknown> = {}) => ({
  id: 'ctx-1',
  state: 'COMPLETE',
  walletId: 'w1',
  tokenId: 'usdc',
  amounts: ['25.50'],
  ...over,
});

describe('routeCircleNotification', () => {
  it('acks pings and routes inbound/outbound', () => {
    expect(routeCircleNotification({})).toBe('ping');
    expect(routeCircleNotification({ notificationId: 'n', notificationType: 'transactions.inbound', notification: {} })).toBe('inbound');
    expect(routeCircleNotification({ notificationId: 'n', notificationType: 'transactions.outbound', notification: {} })).toBe('outbound');
    expect(routeCircleNotification({ notificationId: 'n', notificationType: 'webhooks.test', notification: {} })).toBe('ignored');
  });
});

describe('evaluateCircleInbound', () => {
  it('credits a confirmed USDC transfer once per Circle transaction id', async () => {
    await expect(evaluateCircleInbound(tx(), usdcCtx)).resolves.toEqual({
      action: 'credit',
      currency: 'USDC',
      walletId: 'w1',
      amount: 25.5,
      dedupeKey: 'inbound:ctx-1',
      reference: 'circle_inflow_ctx-1',
    });
  });

  it('ignores non-terminal states', async () => {
    await expect(evaluateCircleInbound(tx({ state: 'CONFIRMING' }), usdcCtx)).resolves.toMatchObject({ action: 'ignore' });
  });

  it('never credits native SOL (Gas Station drip) or unresolvable tokens to the USDC ledger', async () => {
    await expect(evaluateCircleInbound(tx({ tokenId: 'sol', amounts: ['0.0009'] }), usdcCtx)).resolves.toMatchObject({
      action: 'ignore',
      reason: 'non-USDC token SOL',
    });
    await expect(evaluateCircleInbound(tx({ tokenId: 'unknown' }), usdcCtx)).resolves.toMatchObject({ action: 'ignore' });
  });

  it('credits EURC on Arc only for the configured contract, failing closed otherwise', async () => {
    await expect(evaluateCircleInbound(tx({ tokenId: 'eurc' }), eurcCtx)).resolves.toMatchObject({ action: 'credit', currency: 'EURC' });
    await expect(evaluateCircleInbound(tx({ tokenId: 'fakeEurc' }), eurcCtx)).resolves.toMatchObject({ action: 'ignore' });
    await expect(evaluateCircleInbound(tx({ tokenId: undefined }), eurcCtx)).resolves.toMatchObject({ action: 'ignore' });
    await expect(
      evaluateCircleInbound(tx({ tokenId: 'eurc' }), { ...eurcCtx, eurcTokenAddress: undefined }),
    ).resolves.toMatchObject({ action: 'ignore' });
  });

  it('refuses amounts the 2dp ledger cannot represent instead of posting junk', async () => {
    await expect(evaluateCircleInbound(tx({ amounts: ['1.005'] }), usdcCtx)).resolves.toMatchObject({
      action: 'refuse',
      dedupeKey: 'inbound:ctx-1',
    });
  });
});
