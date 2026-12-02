/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/modules/wallets/interfaces).
 * Shown for review only; NOT compiled in this repository.
 * Circle contracts only; the other payment-rail contracts are omitted.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

export interface WalletProviderInterface {
  initiateDeposit(
    amount: number,
    currency: string,
    userId: number,
    opts?: { email?: string; reference?: string; blnkTransactionId?: string },
  ): Promise<{ transactionId: string; status: string; paymentLink?: string }>;

  initiateWithdrawal(
    amount: number,
    currency: string,
    bankDetails?: any,
    opts?: { reference?: string },
  ): Promise<{
    transactionId: string;
    status: string;
    providerReference?: string;
    // FW external payouts charge a non-zero fee (internal moves are 0). Null when
    // the provider response doesn't carry it (reconcile later via getTransfer).
    fee?: number | null;
  }>;

  getProviderBalance(currency: string): Promise<number>;
}

/**
 * Circle W3S (Programmable Wallets) operations — the investor USDC custody wallet
 * on Solana (T4.2). Developer-controlled: every write signs an `entitySecretCiphertext`
 * (single-use RSA-OAEP-SHA256 over the registered entity secret). Docs:
 * https://developers.circle.com/w3s/programmable-wallets
 *   wallet create:  POST /v1/w3s/developer/wallets   (walletSetId, blockchains[], accountType EOA)
 *   balances:       GET  /v1/w3s/wallets/{id}/balances
 *
 * Test vs live is the CIRCLE_API_KEY prefix (TEST_API_KEY: / LIVE_API_KEY:) plus the
 * blockchain (SOL-DEVNET vs SOL). Solana wallets are `EOA` (SCA is EVM-only).
 */
export interface CircleProviderInterface extends WalletProviderInterface {
  /** Create the investor's developer-controlled USDC wallet (Solana). */
  createUsdcWallet(): Promise<{
    walletId: string;
    address: string;
    blockchain: string;
  }>;

  /**
   * On-chain USDC balance for a wallet (used by reconciliation). Returns the USDC
   * token amount as a number, 0 when the wallet holds no USDC yet.
   */
  getUsdcBalance(walletId: string): Promise<number>;

  /**
   * Create one developer-controlled wallet on any supported chain — e.g. the
   * investor's EURC wallet on ARC/ARC-TESTNET (`SCA`, Gas Station sponsored).
   */
  createWallet(params: {
    walletSetId: string;
    blockchain: string;
    accountType: 'EOA' | 'SCA';
  }): Promise<{
    walletId: string;
    address: string;
    blockchain: string;
    accountType: string;
  }>;

  /**
   * On-chain balance of a token symbol (e.g. 'EURC'); 0 when unfunded. When
   * `tokenAddress` is given only that contract counts (symbols are spoofable).
   */
  getTokenBalance(
    walletId: string,
    symbol: string,
    tokenAddress?: string,
  ): Promise<number>;

  /**
   * Send USDC on-chain from a developer-controlled wallet to an external address
   * (T4.2c withdrawal / fee sweep). Gasless via the Gas Station policy on the
   * wallet set. Returns the Circle transaction id (→ correlated by the
   * `transactions.outbound` webhook) and its initial state.
   */
  sendUsdc(params: {
    walletId: string;
    destinationAddress: string;
    amount: number;
  }): Promise<{ transactionId: string; state: string }>;

  /**
   * Resolve a Circle token id to its symbol (e.g. 'USDC', 'SOL'). Circle's
   * inbound webhooks fire for EVERY transfer to a monitored wallet — including
   * native SOL (the gas-station drip) — and identify the asset only by
   * `tokenId`, so the credit path must check it before touching the USDC
   * ledger. Returns null when the token cannot be resolved.
   */
  resolveTokenSymbol(tokenId: string): Promise<string | null>;

  /**
   * Resolve a Circle token id to its symbol, contract address and chain. On EVM
   * chains (Arc) any contract can call itself "EURC", so crediting EURC must
   * match the contract address, not just the symbol. Null when unresolvable.
   */
  resolveToken(tokenId: string): Promise<CircleTokenInfo | null>;
}

export interface CircleTokenInfo {
  symbol: string;
  tokenAddress: string | null;
  blockchain: string | null;
}

export const CIRCLE_PROVIDER = Symbol('CIRCLE_PROVIDER');
