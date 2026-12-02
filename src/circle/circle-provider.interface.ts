/**
 * Circle Developer-Controlled Wallets (W3S) contract used by the BuildVest
 * platform. Every investor gets a developer-controlled USDC wallet on Solana
 * (`EOA`) and, behind a feature flag, a EURC wallet on Arc (`SCA`, so Circle
 * Gas Station sponsors the gas). Every write is authorised with a single-use
 * `entitySecretCiphertext` (RSA-OAEP / SHA-256 over the registered entity secret).
 *
 *   wallet create   POST /v1/w3s/developer/wallets
 *   balances        GET  /v1/w3s/wallets/{id}/balances
 *   transfer        POST /v1/w3s/developer/transactions/transfer
 *   token lookup    GET  /v1/w3s/tokens/{id}
 *   entity key      GET  /v1/w3s/config/entity/publicKey
 *
 * Docs: https://developers.circle.com/wallets/dev-controlled
 */

export type CircleAccountType = 'EOA' | 'SCA';

export interface CircleWallet {
  walletId: string;
  address: string;
  blockchain: string;
  accountType: string;
}

export interface CircleTokenInfo {
  symbol: string;
  tokenAddress: string | null;
  blockchain: string | null;
}

export interface CircleTransfer {
  transactionId: string;
  state: string;
}

export interface CircleProviderInterface {
  /** The investor's USDC wallet on the configured Solana chain (`EOA`). */
  createUsdcWallet(): Promise<CircleWallet>;

  /** One developer-controlled wallet on any Circle-supported chain (e.g. `ARC-TESTNET`, `SCA`). */
  createWallet(params: {
    walletSetId: string;
    blockchain: string;
    accountType: CircleAccountType;
  }): Promise<CircleWallet>;

  /** On-chain USDC balance (reconciliation); 0 when unfunded. */
  getUsdcBalance(walletId: string): Promise<number>;

  /**
   * On-chain balance of one token symbol; 0 when unfunded. With `tokenAddress`
   * only that contract counts — a symbol alone is spoofable on EVM chains.
   */
  getTokenBalance(walletId: string, symbol: string, tokenAddress?: string): Promise<number>;

  /** Gasless (Gas Station-sponsored) USDC transfer to an external address. */
  sendUsdc(params: {
    walletId: string;
    destinationAddress: string;
    amount: number;
  }): Promise<CircleTransfer>;

  /** Token id → symbol, used to gate webhook credits. Null when unresolvable. */
  resolveTokenSymbol(tokenId: string): Promise<string | null>;

  /** Token id → symbol, contract address and chain. Null when unresolvable. */
  resolveToken(tokenId: string): Promise<CircleTokenInfo | null>;
}

/** Thrown for any Circle failure. The platform maps this to HTTP 503. */
export class CircleUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircleUnavailableError';
  }
}
