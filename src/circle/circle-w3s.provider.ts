import { constants, publicEncrypt, randomUUID } from 'crypto';
import { Logger, silentLogger } from '../errors';
import { CircleHttp, CircleHttpError, createCircleHttp } from './circle-http';
import {
  CircleAccountType,
  CircleProviderInterface,
  CircleTokenInfo,
  CircleTransfer,
  CircleUnavailableError,
  CircleWallet,
} from './circle-provider.interface';

export interface CircleW3sConfig {
  /** `TEST_API_KEY:…` (sandbox) or `LIVE_API_KEY:…` — both hit api.circle.com. */
  apiKey: string;
  /** 64-hex entity secret registered in the Circle console. Never logged or persisted here. */
  entitySecret: string;
  walletSetId: string;
  /** `SOL-DEVNET` (sandbox) or `SOL` (production). */
  blockchain?: string;
  baseUrl?: string;
}

/**
 * Circle W3S developer-controlled wallets — framework-free port of BuildVest's
 * production `CircleW3sProvider` (NestJS original in
 * `reference/circle/backend/circle-w3s.provider.ts`). Same endpoints, payloads
 * and safety rules:
 *
 * - a fresh `entitySecretCiphertext` and `idempotencyKey` for every write;
 * - Solana wallets are `EOA`; Arc wallets are `SCA` so Gas Station can sponsor gas;
 * - transfers are gasless for the investor — `feeLevel` is required by the API
 *   but the wallet set's Gas Station policy pays;
 * - balances can be pinned to a contract address (symbols are spoofable on EVM);
 * - every failure surfaces as `CircleUnavailableError`, never a silent no-op.
 */
export class CircleW3sProvider implements CircleProviderInterface {
  private readonly blockchain: string;
  private readonly tokenCache = new Map<string, CircleTokenInfo>();

  constructor(
    private readonly config: CircleW3sConfig,
    private readonly http: CircleHttp = createCircleHttp({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    }),
    private readonly logger: Logger = silentLogger,
  ) {
    this.blockchain = config.blockchain ?? 'SOL-DEVNET';
  }

  async createUsdcWallet(): Promise<CircleWallet> {
    if (!this.config.walletSetId) {
      throw new CircleUnavailableError('Circle wallet set not configured (CIRCLE_WALLET_SET_ID)');
    }
    return this.createWallet({
      walletSetId: this.config.walletSetId,
      blockchain: this.blockchain,
      accountType: 'EOA',
    });
  }

  async createWallet(params: {
    walletSetId: string;
    blockchain: string;
    accountType: CircleAccountType;
  }): Promise<CircleWallet> {
    if (!params.walletSetId) {
      throw new CircleUnavailableError('Circle wallet set not configured');
    }
    try {
      const ciphertext = await this.entitySecretCiphertext();
      const body = await this.http.post('/v1/w3s/developer/wallets', {
        idempotencyKey: randomUUID(),
        entitySecretCiphertext: ciphertext,
        walletSetId: params.walletSetId,
        blockchains: [params.blockchain],
        count: 1,
        accountType: params.accountType,
      });
      const wallet = body?.data?.wallets?.[0];
      if (!wallet?.id || !wallet?.address) {
        throw new CircleUnavailableError('Circle wallet create returned no wallet');
      }
      return {
        walletId: String(wallet.id),
        address: String(wallet.address),
        blockchain: String(wallet.blockchain ?? params.blockchain),
        accountType: String(wallet.accountType ?? params.accountType),
      };
    } catch (error) {
      this.logger.error(`Circle wallet create (${params.blockchain}) failed: ${errMsg(error)}`);
      throw new CircleUnavailableError('Failed to create Circle wallet');
    }
  }

  getUsdcBalance(walletId: string): Promise<number> {
    return this.getTokenBalance(walletId, 'USDC');
  }

  async getTokenBalance(walletId: string, symbol: string, tokenAddress?: string): Promise<number> {
    const wanted = symbol.toUpperCase();
    const wantedAddress = tokenAddress?.toLowerCase();
    try {
      const balances = await this.tokenBalances(walletId);
      return balances
        .filter((b) => (b.token?.symbol ?? '').toUpperCase() === wanted)
        .filter(
          (b) => !wantedAddress || (b.token?.tokenAddress ?? '').toLowerCase() === wantedAddress,
        )
        .reduce((sum, b) => sum + Number(b.amount ?? 0), 0);
    } catch (error) {
      this.logger.error(`Circle balance failed: ${errMsg(error)}`);
      throw new CircleUnavailableError('Circle balance unavailable');
    }
  }

  async sendUsdc(params: {
    walletId: string;
    destinationAddress: string;
    amount: number;
  }): Promise<CircleTransfer> {
    try {
      const usdc = (await this.tokenBalances(params.walletId)).find(
        (b) => (b.token?.symbol ?? '').toUpperCase() === 'USDC',
      );
      if (!usdc?.token?.id) {
        throw new CircleUnavailableError('Source wallet holds no USDC token to send');
      }
      const ciphertext = await this.entitySecretCiphertext();
      const body = await this.http.post('/v1/w3s/developer/transactions/transfer', {
        idempotencyKey: randomUUID(),
        entitySecretCiphertext: ciphertext,
        walletId: params.walletId,
        tokenId: String(usdc.token.id),
        destinationAddress: params.destinationAddress,
        amounts: [String(params.amount)],
        // Required by the API; the Gas Station policy on the wallet set pays.
        feeLevel: 'MEDIUM',
      });
      const tx = body?.data;
      if (!tx?.id) {
        throw new CircleUnavailableError('Circle transfer returned no transaction id');
      }
      return { transactionId: String(tx.id), state: String(tx.state ?? 'INITIATED') };
    } catch (error) {
      this.logger.error(`Circle USDC transfer failed: ${errMsg(error)}`);
      throw new CircleUnavailableError('Failed to send USDC');
    }
  }

  async resolveTokenSymbol(tokenId: string): Promise<string | null> {
    return (await this.resolveToken(tokenId))?.symbol ?? null;
  }

  async resolveToken(tokenId: string): Promise<CircleTokenInfo | null> {
    const cached = this.tokenCache.get(tokenId);
    if (cached) return cached;
    try {
      const body = await this.http.get(`/v1/w3s/tokens/${encodeURIComponent(tokenId)}`);
      const token = body?.data?.token;
      if (!token?.symbol) return null;
      const info: CircleTokenInfo = {
        symbol: String(token.symbol),
        tokenAddress: token.tokenAddress ? String(token.tokenAddress) : null,
        blockchain: token.blockchain ? String(token.blockchain) : null,
      };
      this.tokenCache.set(tokenId, info); // token ids are immutable
      return info;
    } catch (error) {
      this.logger.warn(`Could not resolve Circle token ${tokenId}: ${errMsg(error)}`);
      return null;
    }
  }

  private async tokenBalances(walletId: string): Promise<
    Array<{ amount?: string; token?: { id?: string; symbol?: string; tokenAddress?: string } }>
  > {
    const body = await this.http.get(`/v1/w3s/wallets/${encodeURIComponent(walletId)}/balances`);
    return Array.isArray(body?.data?.tokenBalances) ? body.data.tokenBalances : [];
  }

  /**
   * Fetch Circle's entity public key and RSA-OAEP(SHA-256) encrypt the entity
   * secret → base64. Single-use per request (Circle rejects replays).
   */
  private async entitySecretCiphertext(): Promise<string> {
    if (!/^[0-9a-fA-F]{64}$/.test(this.config.entitySecret)) {
      throw new CircleUnavailableError('Circle entity secret not configured (CIRCLE_ENTITY_SECRET — 64 hex)');
    }
    const body = await this.http.get('/v1/w3s/config/entity/publicKey');
    const publicKey = body?.data?.publicKey;
    if (!publicKey) throw new CircleUnavailableError('Circle public key unavailable');
    return publicEncrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(this.config.entitySecret, 'hex'),
    ).toString('base64');
  }
}

function errMsg(error: unknown): string {
  if (error instanceof CircleHttpError) return JSON.stringify(error.body);
  return (error as Error)?.message ?? 'unknown';
}
