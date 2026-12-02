/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/modules/wallets/providers).
 * Shown for review only; NOT compiled in this repository. It depends on
 * NestJS configuration and wallet-module wiring that are not published here.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { constants, publicEncrypt, randomUUID } from 'crypto';
import {
  CircleProviderInterface,
  CircleTokenInfo,
} from '../interfaces/wallet-provider.interface';

/**
 * Live Circle W3S (Programmable Wallets) provider for investor USDC custody on
 * Solana (T4.2). Developer-controlled wallets: every write mints a single-use
 * `entitySecretCiphertext` = RSA-OAEP(SHA-256) over the registered entity secret,
 * base64. The chain (public key → wallet create → balances) is the same one proven
 * end-to-end against SOL-DEVNET before this provider was wired.
 *
 * Test vs live is the CIRCLE_API_KEY prefix (TEST_API_KEY: / LIVE_API_KEY:) plus
 * CIRCLE_BLOCKCHAIN (SOL-DEVNET sandbox vs SOL prod). Both use api.circle.com.
 *
 * Wired: wallet creation, balance reads, and on-chain USDC send (`sendUsdc`, the
 * T4.2c withdrawal/fee-sweep + T4.2d swap leg). The generic `initiateDeposit`/
 * `initiateWithdrawal`/`getProviderBalance` don't map to the W3S model and throw
 * so a misconfiguration can never silently no-op a money move.
 */
@Injectable()
export class CircleW3sProvider implements CircleProviderInterface {
  private readonly logger = new Logger(CircleW3sProvider.name);
  private readonly http: AxiosInstance;
  private readonly walletSetId: string;
  private readonly blockchain: string;
  private readonly entitySecret: string;

  constructor(private readonly config: ConfigService) {
    const baseURL =
      this.config.get<string>('app.providers.circleBaseUrl') ??
      'https://api.circle.com';
    const apiKey = this.config.get<string>('app.providers.circleApiKey') ?? '';
    this.walletSetId =
      this.config.get<string>('app.providers.circleWalletSetId') ?? '';
    this.blockchain =
      this.config.get<string>('app.providers.circleBlockchain') ?? 'SOL-DEVNET';
    this.entitySecret =
      this.config.get<string>('app.providers.circleEntitySecret') ?? '';
    this.http = axios.create({
      baseURL,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 20000,
    });
  }

  /**
   * Create the investor's developer-controlled USDC wallet on Solana. Solana uses
   * `accountType: 'EOA'` (SCA is EVM-only). Returns the Circle wallet id
   * (→ UserWallet.providerRef) and on-chain address (→ solanaWalletAddress).
   */
  async createUsdcWallet(): Promise<{
    walletId: string;
    address: string;
    blockchain: string;
  }> {
    if (!this.walletSetId) {
      throw new ServiceUnavailableException(
        'Circle wallet set not configured (CIRCLE_WALLET_SET_ID)',
      );
    }
    return this.createWallet({
      walletSetId: this.walletSetId,
      blockchain: this.blockchain,
      accountType: 'EOA',
    });
  }

  /**
   * Create one developer-controlled wallet on any Circle-supported chain. Used
   * for the investor's EURC wallet on Arc (SCA, so Gas Station can sponsor the
   * USDC gas) alongside the Solana USDC wallet above.
   */
  async createWallet(params: {
    walletSetId: string;
    blockchain: string;
    accountType: 'EOA' | 'SCA';
  }): Promise<{
    walletId: string;
    address: string;
    blockchain: string;
    accountType: string;
  }> {
    if (!params.walletSetId) {
      throw new ServiceUnavailableException('Circle wallet set not configured');
    }
    try {
      const ciphertext = await this.entitySecretCiphertext();
      const { data } = await this.http.post('/v1/w3s/developer/wallets', {
        idempotencyKey: randomUUID(),
        entitySecretCiphertext: ciphertext,
        walletSetId: params.walletSetId,
        blockchains: [params.blockchain],
        count: 1,
        accountType: params.accountType,
      });
      const wallet = data?.data?.wallets?.[0];
      if (!wallet?.id || !wallet?.address) {
        throw new ServiceUnavailableException(
          'Circle wallet create returned no wallet',
        );
      }
      return {
        walletId: String(wallet.id),
        address: String(wallet.address),
        blockchain: String(wallet.blockchain ?? params.blockchain),
        accountType: String(wallet.accountType ?? params.accountType),
      };
    } catch (error) {
      this.logger.error(
        `Circle wallet create (${params.blockchain}) failed: ${errMsg(error)}`,
      );
      throw new ServiceUnavailableException('Failed to create Circle wallet');
    }
  }

  /**
   * On-chain USDC balance for a wallet (reconciliation). Sums the USDC token
   * balances; returns 0 when the wallet holds no USDC yet (unfunded).
   */
  async getUsdcBalance(walletId: string): Promise<number> {
    return this.getTokenBalance(walletId, 'USDC');
  }

  /**
   * On-chain balance of one token symbol (e.g. EURC on Arc); 0 when unfunded.
   * Pass `tokenAddress` to count only the genuine contract — a symbol alone can
   * be spoofed by any token deployed on an EVM chain.
   */
  async getTokenBalance(
    walletId: string,
    symbol: string,
    tokenAddress?: string,
  ): Promise<number> {
    const wanted = symbol.toUpperCase();
    const wantedAddress = tokenAddress?.toLowerCase();
    try {
      const { data } = await this.http.get(
        `/v1/w3s/wallets/${encodeURIComponent(walletId)}/balances`,
      );
      const balances: Array<{
        amount?: string;
        token?: { symbol?: string; tokenAddress?: string };
      }> = Array.isArray(data?.data?.tokenBalances)
        ? data.data.tokenBalances
        : [];
      return balances
        .filter((b) => (b.token?.symbol ?? '').toUpperCase() === wanted)
        .filter(
          (b) =>
            !wantedAddress ||
            (b.token?.tokenAddress ?? '').toLowerCase() === wantedAddress,
        )
        .reduce((sum, b) => sum + Number(b.amount ?? 0), 0);
    } catch (error) {
      this.logger.error(`Circle balance failed: ${errMsg(error)}`);
      throw new ServiceUnavailableException('Circle balance unavailable');
    }
  }

  /**
   * Send USDC on-chain to an external address (T4.2c). Resolves the wallet's USDC
   * `tokenId`, then creates a developer-controlled transfer signed with a single-use
   * entity-secret ciphertext. Gasless via the wallet set's Gas Station policy
   * (`feeLevel` is required by the API but the paymaster sponsors the gas).
   */
  async sendUsdc(params: {
    walletId: string;
    destinationAddress: string;
    amount: number;
  }): Promise<{ transactionId: string; state: string }> {
    try {
      const tokenId = await this.resolveUsdcTokenId(params.walletId);
      if (!tokenId) {
        throw new ServiceUnavailableException(
          'Source wallet holds no USDC token to send',
        );
      }
      const ciphertext = await this.entitySecretCiphertext();
      const { data } = await this.http.post(
        '/v1/w3s/developer/transactions/transfer',
        {
          idempotencyKey: randomUUID(),
          entitySecretCiphertext: ciphertext,
          walletId: params.walletId,
          tokenId,
          destinationAddress: params.destinationAddress,
          amounts: [String(params.amount)],
          feeLevel: 'MEDIUM',
        },
      );
      const tx = data?.data;
      if (!tx?.id) {
        throw new ServiceUnavailableException(
          'Circle transfer returned no transaction id',
        );
      }
      return {
        transactionId: String(tx.id),
        state: String(tx.state ?? 'INITIATED'),
      };
    } catch (error) {
      this.logger.error(`Circle USDC transfer failed: ${errMsg(error)}`);
      throw new ServiceUnavailableException('Failed to send USDC');
    }
  }

  /** The wallet's USDC token id (needed to specify what to transfer). */
  /** tokenId → token identity, cached (token ids are immutable). Null on failure. */
  private readonly tokenCache = new Map<string, CircleTokenInfo>();

  async resolveTokenSymbol(tokenId: string): Promise<string | null> {
    return (await this.resolveToken(tokenId))?.symbol ?? null;
  }

  async resolveToken(tokenId: string): Promise<CircleTokenInfo | null> {
    const cached = this.tokenCache.get(tokenId);
    if (cached) return cached;
    try {
      const { data } = await this.http.get(
        `/v1/w3s/tokens/${encodeURIComponent(tokenId)}`,
      );
      const token = data?.data?.token;
      if (!token?.symbol) return null;
      const info: CircleTokenInfo = {
        symbol: String(token.symbol),
        tokenAddress: token.tokenAddress ? String(token.tokenAddress) : null,
        blockchain: token.blockchain ? String(token.blockchain) : null,
      };
      this.tokenCache.set(tokenId, info);
      return info;
    } catch (error) {
      this.logger.warn(
        `Could not resolve Circle token ${tokenId}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  private async resolveUsdcTokenId(walletId: string): Promise<string | null> {
    const { data } = await this.http.get(
      `/v1/w3s/wallets/${encodeURIComponent(walletId)}/balances`,
    );
    const balances: Array<{ token?: { id?: string; symbol?: string } }> =
      Array.isArray(data?.data?.tokenBalances) ? data.data.tokenBalances : [];
    const usdc = balances.find(
      (b) => (b.token?.symbol ?? '').toUpperCase() === 'USDC',
    );
    return usdc?.token?.id ? String(usdc.token.id) : null;
  }

  /**
   * Fetch Circle's entity public key and RSA-OAEP(SHA-256) encrypt the entity
   * secret → base64. Single-use per request (Circle rejects replays).
   */
  private async entitySecretCiphertext(): Promise<string> {
    if (!/^[0-9a-fA-F]{64}$/.test(this.entitySecret)) {
      throw new ServiceUnavailableException(
        'Circle entity secret not configured (CIRCLE_ENTITY_SECRET — 64 hex)',
      );
    }
    const { data } = await this.http.get('/v1/w3s/config/entity/publicKey');
    const publicKey = data?.data?.publicKey;
    if (!publicKey) {
      throw new ServiceUnavailableException('Circle public key unavailable');
    }
    return publicEncrypt(
      {
        key: publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      Buffer.from(this.entitySecret, 'hex'),
    ).toString('base64');
  }

  // ─── WalletProviderInterface (money movement deferred to P1.3) ─────────────

  async initiateDeposit(): Promise<{ transactionId: string; status: string }> {
    throw new ServiceUnavailableException(
      'Circle USDC deposit not implemented (P1.3)',
    );
  }

  async initiateWithdrawal(): Promise<{
    transactionId: string;
    status: string;
  }> {
    throw new ServiceUnavailableException(
      'Circle USDC withdrawal not implemented (P1.3)',
    );
  }

  /**
   * Aggregate provider balance for a currency isn't a single Circle figure (USDC
   * is spread across per-investor wallets); reconciliation uses getUsdcBalance per
   * wallet instead. Guarded so it can't be mistaken for a real merchant float.
   */
  async getProviderBalance(): Promise<number> {
    throw new ServiceUnavailableException(
      'Circle has no aggregate provider balance — use getUsdcBalance per wallet',
    );
  }
}

function errMsg(error: unknown): string {
  if (axios.isAxiosError(error)) {
    return JSON.stringify(error.response?.data ?? error.message);
  }
  return (error as Error)?.message ?? 'unknown';
}
