import { constants, generateKeyPairSync, privateDecrypt } from 'crypto';
import { CircleHttp } from '../src/circle/circle-http';
import { CircleW3sProvider } from '../src/circle/circle-w3s.provider';
import { CircleUnavailableError } from '../src/circle/circle-provider.interface';

const ENTITY_SECRET = 'ab'.repeat(32);
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const decrypt = (ciphertext: string) =>
  privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(ciphertext, 'base64'),
  ).toString('hex');

function fakeHttp(balances: unknown[] = []) {
  const posts: Array<{ path: string; body: any }> = [];
  const http: CircleHttp = {
    get: jest.fn(async (path: string) => {
      if (path === '/v1/w3s/config/entity/publicKey') return { data: { publicKey: publicPem } };
      if (path.endsWith('/balances')) return { data: { tokenBalances: balances } };
      if (path.startsWith('/v1/w3s/tokens/')) {
        return { data: { token: { symbol: 'EURC', tokenAddress: '0xE', blockchain: 'ARC-TESTNET' } } };
      }
      throw new Error(`unexpected GET ${path}`);
    }),
    post: jest.fn(async (path: string, body: any) => {
      posts.push({ path, body });
      if (path === '/v1/w3s/developer/wallets') {
        return { data: { wallets: [{ id: 'w1', address: 'addr1', blockchain: body.blockchains[0], accountType: body.accountType }] } };
      }
      return { data: { id: 'tx1', state: 'INITIATED' } };
    }),
  };
  return { http, posts };
}

const config = { apiKey: 'TEST_API_KEY:x', entitySecret: ENTITY_SECRET, walletSetId: 'ws1' };

describe('CircleW3sProvider', () => {
  it('creates a Solana EOA wallet with a decryptable, single-use entity-secret ciphertext', async () => {
    const { http, posts } = fakeHttp();
    const provider = new CircleW3sProvider(config, http);

    const a = await provider.createUsdcWallet();
    await provider.createUsdcWallet();

    expect(a).toEqual({ walletId: 'w1', address: 'addr1', blockchain: 'SOL-DEVNET', accountType: 'EOA' });
    expect(posts[0].body).toMatchObject({ walletSetId: 'ws1', blockchains: ['SOL-DEVNET'], accountType: 'EOA', count: 1 });
    expect(decrypt(posts[0].body.entitySecretCiphertext)).toBe(ENTITY_SECRET);
    // OAEP is randomised and idempotency keys are fresh: nothing is replayable.
    expect(posts[0].body.entitySecretCiphertext).not.toBe(posts[1].body.entitySecretCiphertext);
    expect(posts[0].body.idempotencyKey).not.toBe(posts[1].body.idempotencyKey);
  });

  it('creates a Gas Station-sponsorable SCA wallet on Arc testnet', async () => {
    const { http, posts } = fakeHttp();
    const wallet = await new CircleW3sProvider(config, http).createWallet({
      walletSetId: 'ws1',
      blockchain: 'ARC-TESTNET',
      accountType: 'SCA',
    });
    expect(wallet.blockchain).toBe('ARC-TESTNET');
    expect(posts[0].body).toMatchObject({ blockchains: ['ARC-TESTNET'], accountType: 'SCA' });
  });

  it('refuses to write without a valid 64-hex entity secret', async () => {
    const { http, posts } = fakeHttp();
    const provider = new CircleW3sProvider({ ...config, entitySecret: 'short' }, http);
    await expect(provider.createUsdcWallet()).rejects.toBeInstanceOf(CircleUnavailableError);
    expect(posts).toHaveLength(0);
  });

  it('counts only the pinned contract when reading a token balance (spoofed EURC ignored)', async () => {
    const { http } = fakeHttp([
      { amount: '10', token: { symbol: 'EURC', tokenAddress: '0xGENUINE' } },
      { amount: '999', token: { symbol: 'EURC', tokenAddress: '0xSPOOF' } },
      { amount: '5.5', token: { symbol: 'USDC' } },
    ]);
    const provider = new CircleW3sProvider(config, http);
    await expect(provider.getTokenBalance('w1', 'eurc', '0xgenuine')).resolves.toBe(10);
    await expect(provider.getUsdcBalance('w1')).resolves.toBe(5.5);
  });

  it('sends USDC by token id with a fee level (gas sponsored by Gas Station)', async () => {
    const { http, posts } = fakeHttp([{ amount: '50', token: { id: 'tok-usdc', symbol: 'USDC' } }]);
    const result = await new CircleW3sProvider(config, http).sendUsdc({
      walletId: 'w1',
      destinationAddress: 'dest',
      amount: 12.5,
    });
    expect(result).toEqual({ transactionId: 'tx1', state: 'INITIATED' });
    expect(posts[0].path).toBe('/v1/w3s/developer/transactions/transfer');
    expect(posts[0].body).toMatchObject({ walletId: 'w1', tokenId: 'tok-usdc', amounts: ['12.5'], feeLevel: 'MEDIUM' });
  });

  it('fails loudly rather than no-op when the wallet holds no USDC', async () => {
    const { http, posts } = fakeHttp([]);
    await expect(
      new CircleW3sProvider(config, http).sendUsdc({ walletId: 'w1', destinationAddress: 'd', amount: 1 }),
    ).rejects.toBeInstanceOf(CircleUnavailableError);
    expect(posts).toHaveLength(0);
  });

  it('caches token lookups (token ids are immutable)', async () => {
    const { http } = fakeHttp();
    const provider = new CircleW3sProvider(config, http);
    await provider.resolveToken('t1');
    await expect(provider.resolveTokenSymbol('t1')).resolves.toBe('EURC');
    expect(http.get).toHaveBeenCalledTimes(1);
  });
});
