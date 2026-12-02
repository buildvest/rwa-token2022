/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/modules/wallets/providers).
 * Shown for review only; NOT compiled in this repository. It depends on
 * NestJS configuration and wallet-module wiring that are not published here.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import {
  CircleProviderInterface,
  CircleTokenInfo,
} from '../interfaces/wallet-provider.interface';

@Injectable()
export class MockCircleProvider implements CircleProviderInterface {
  async createUsdcWallet(): Promise<{
    walletId: string;
    address: string;
    blockchain: string;
  }> {
    // Shape-mirror a real W3S wallet: UUID id + base58-ish Solana address.
    return {
      walletId: randomUUID(),
      address: `mock${randomBytes(16).toString('hex')}`,
      blockchain: 'SOL-DEVNET',
    };
  }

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
    const evm = !params.blockchain.startsWith('SOL');
    return {
      walletId: randomUUID(),
      address: evm
        ? `0x${randomBytes(20).toString('hex')}`
        : `mock${randomBytes(16).toString('hex')}`,
      blockchain: params.blockchain,
      accountType: params.accountType,
    };
  }

  async getTokenBalance(
    walletId: string,
    symbol: string,
    tokenAddress?: string,
  ): Promise<number> {
    void walletId;
    void symbol;
    void tokenAddress;
    return 0;
  }

  async resolveTokenSymbol(_tokenId: string): Promise<string | null> {
    return 'USDC'; // the mock chain only ever moves USDC
  }

  async resolveToken(_tokenId: string): Promise<CircleTokenInfo | null> {
    return { symbol: 'USDC', tokenAddress: null, blockchain: 'SOL-DEVNET' };
  }

  async getUsdcBalance(walletId: string): Promise<number> {
    void walletId;
    // Mock wallets hold no real USDC — reconciliation treats this as 0 on-chain.
    return 0;
  }

  async sendUsdc(params: {
    walletId: string;
    destinationAddress: string;
    amount: number;
  }): Promise<{ transactionId: string; state: string }> {
    void params;
    return {
      transactionId: `mock_circle_tx_${randomUUID()}`,
      state: 'INITIATED',
    };
  }

  async initiateDeposit(
    amount: number,
    currency: string,
    userId: number,
  ): Promise<{ transactionId: string; status: string }> {
    void amount;
    void currency;
    void userId;
    return {
      transactionId: `mock_circle_dep_${randomUUID()}`,
      status: 'pending',
    };
  }

  async initiateWithdrawal(
    amount: number,
    currency: string,
    bankDetails?: any,
  ): Promise<{ transactionId: string; status: string }> {
    void amount;
    void currency;
    void bankDetails;
    return {
      transactionId: `mock_circle_wd_${randomUUID()}`,
      status: 'pending',
    };
  }

  async getProviderBalance(currency: string): Promise<number> {
    void currency;
    return 999999999;
  }
}
