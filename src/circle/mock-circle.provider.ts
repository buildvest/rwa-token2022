import { randomBytes, randomUUID } from 'crypto';
import {
  CircleAccountType,
  CircleProviderInterface,
  CircleTokenInfo,
  CircleTransfer,
  CircleWallet,
} from './circle-provider.interface';

/**
 * In-memory stand-in used in CI and in environments where Circle is switched
 * off. Shape-mirrors real W3S responses; holds no money (balances are 0, so
 * reconciliation never mistakes a mock wallet for a funded one).
 */
export class MockCircleProvider implements CircleProviderInterface {
  async createUsdcWallet(): Promise<CircleWallet> {
    return this.createWallet({ walletSetId: 'mock', blockchain: 'SOL-DEVNET', accountType: 'EOA' });
  }

  async createWallet(params: {
    walletSetId: string;
    blockchain: string;
    accountType: CircleAccountType;
  }): Promise<CircleWallet> {
    const evm = !params.blockchain.startsWith('SOL');
    return {
      walletId: randomUUID(),
      address: evm ? `0x${randomBytes(20).toString('hex')}` : `mock${randomBytes(16).toString('hex')}`,
      blockchain: params.blockchain,
      accountType: params.accountType,
    };
  }

  async getUsdcBalance(): Promise<number> {
    return 0;
  }

  async getTokenBalance(): Promise<number> {
    return 0;
  }

  async sendUsdc(): Promise<CircleTransfer> {
    return { transactionId: `mock_circle_tx_${randomUUID()}`, state: 'INITIATED' };
  }

  async resolveTokenSymbol(): Promise<string | null> {
    return 'USDC'; // the mock chain only ever moves USDC
  }

  async resolveToken(): Promise<CircleTokenInfo | null> {
    return { symbol: 'USDC', tokenAddress: null, blockchain: 'SOL-DEVNET' };
  }
}
