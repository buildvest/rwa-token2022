# Circle integrations — BuildVest on the Vest Thesis stack

_As of 2 December 2026. Source of truth: BuildVest's private backend and
frontend repositories; this document is the public summary._

BuildVest is the first operator running on Vest Thesis infrastructure. Circle
is its stablecoin layer: every investor's USDC cash wallet is a Circle
developer-controlled wallet, gas is sponsored through Circle Gas Station, and
Circle webhooks drive deposit crediting. Arc is the next chain: EURC wallets on
Arc are built and behind a feature flag.

## 1. Product map — where each Circle product lives in code

| Circle product | Status | Runnable + tested (this repo) | Production extract (read-only) |
|---|---|---|---|
| **USDC** — investor cash balance, deposits, withdrawals, escrow | Live on Solana devnet | [`src/circle/circle-w3s.provider.ts`](../src/circle/circle-w3s.provider.ts) (`getUsdcBalance`, `sendUsdc`) · [`src/circle/inbound-credit-policy.ts`](../src/circle/inbound-credit-policy.ts) | [`reference/circle/backend/circle-w3s.provider.ts`](../reference/circle/backend/circle-w3s.provider.ts) · [`reference/circle/backend/circle-inbound.extract.ts`](../reference/circle/backend/circle-inbound.extract.ts) |
| **Wallets** (developer-controlled, W3S) — one custodial wallet per investor, created at KYC approval | Live on Solana devnet (`SOL-DEVNET`, `EOA`); Arc testnet (`ARC-TESTNET`, `SCA`): first wallet [`0x7451377b…0f9b`](https://explorer.testnet.arc.io/address/0x7451377b0a53d36004f0b522acd697407d6d0f9b) provisioned and funded ([tx `0x71e48e9a…13a5`](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) | [`src/circle/circle-w3s.provider.ts`](../src/circle/circle-w3s.provider.ts) (`createUsdcWallet`, `createWallet`, `entitySecretCiphertext`) | [`reference/circle/backend/circle-w3s.provider.ts`](../reference/circle/backend/circle-w3s.provider.ts) · [`wallet-provider.interface.ts`](../reference/circle/backend/wallet-provider.interface.ts) |
| **Gas Station** (Circle's paymaster for developer-controlled wallets) — investors never hold SOL or pay gas | Live for Solana sends; Arc testnet policy enabled | [`src/circle/circle-w3s.provider.ts`](../src/circle/circle-w3s.provider.ts) (`sendUsdc` → `feeLevel`, `createWallet` → `SCA` on Arc) · native-SOL gas drip filtered in [`inbound-credit-policy.ts`](../src/circle/inbound-credit-policy.ts) | [`reference/circle/backend/circle-w3s.provider.ts`](../reference/circle/backend/circle-w3s.provider.ts) |
| **Webhooks** (v2 notifications) — `transactions.inbound` / `transactions.outbound` | Live | [`src/circle/circle-webhook-verifier.ts`](../src/circle/circle-webhook-verifier.ts) · [`src/circle/inbound-credit-policy.ts`](../src/circle/inbound-credit-policy.ts) | [`reference/circle/backend/circle-webhook.service.ts`](../reference/circle/backend/circle-webhook.service.ts) (+ spec) · [`circle-inbound.extract.ts`](../reference/circle/backend/circle-inbound.extract.ts) |
| **EURC on Arc** | Live on Arc testnet (sandbox, flag on) — 20 EURC deposit credited ([tx](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) | [`src/circle/inbound-credit-policy.ts`](../src/circle/inbound-credit-policy.ts) (contract-pinned EURC credit) · [`src/circle/arc-explorer.ts`](../src/circle/arc-explorer.ts) | [`reference/circle/frontend/arc-explorer.ts`](../reference/circle/frontend/arc-explorer.ts) · [`circle-inbound.extract.ts`](../reference/circle/backend/circle-inbound.extract.ts) (`rejectNonEurcToken`) |
| **CCTP V2** — treasury USDC Solana → Arc | Planned | — | see §4 |

Tests: [`test/circle-w3s.spec.ts`](../test/circle-w3s.spec.ts),
[`test/circle-webhook-verifier.spec.ts`](../test/circle-webhook-verifier.spec.ts),
[`test/inbound-credit-policy.spec.ts`](../test/inbound-credit-policy.spec.ts),
[`test/arc-explorer.spec.ts`](../test/arc-explorer.spec.ts) — run with `npm test`.

## 2. Flows

### 2.1 Wallet provisioning

KYC approval triggers `ensureInvestorWallets`, which calls
`createUsdcWallet()` → `POST /v1/w3s/developer/wallets` with
`accountType: EOA` on Solana. The Circle wallet id is stored as the investor
wallet's provider reference; the address is the investor's on-chain USDC
address. The investor never sees a key or seed phrase.

Each write fetches Circle's entity public key and sends a fresh
`entitySecretCiphertext` (RSA-OAEP / SHA-256) plus a fresh `idempotencyKey`.
The entity secret is held in the platform's secret store, never in code.

With EURC enabled, the same wallet set provisions a second wallet on
`ARC-TESTNET` with `accountType: SCA` — the account type Gas Station can sponsor
on EVM chains, so investors never need USDC for gas on Arc.

### 2.2 Deposits (inbound USDC / EURC)

```mermaid
sequenceDiagram
    participant Chain as Solana / Arc
    participant Circle as Circle W3S
    participant API as BuildVest API
    participant Ledger as Cash ledger
    Chain->>Circle: transfer to investor wallet
    Circle->>API: POST /webhooks/circle (transactions.inbound)<br/>X-Circle-Signature, X-Circle-Key-Id
    API->>Circle: GET /v2/notifications/publicKey/{keyId} (cached)
    API->>API: verify ECDSA P-256 over raw body
    API->>API: dedupe notificationId
    API->>Circle: GET /v1/w3s/tokens/{tokenId} (cached)
    API->>API: inbound credit policy<br/>terminal state · token = USDC / pinned EURC contract<br/>amount > 0 · ledger precision · dedupe tx id
    API->>Ledger: credit investor 1:1 (once per Circle tx)
```

Rules enforced before any credit (all fail closed):

1. ECDSA signature valid for the raw body (DER or IEEE-P1363).
2. Notification id not seen before; Circle transaction id not credited before.
3. Terminal state only (`COMPLETE` / `CONFIRMED`).
4. USDC wallets: token must resolve to `USDC`. Circle notifies for native SOL
   too (the Gas Station drip), which was once observed being mis-credited as
   "0.0009 USDC" — the rule exists because of that.
5. EURC wallets on Arc: symbol `EURC` **and** contract address equal to the
   configured EURC contract. Anyone can deploy a token called "EURC".
6. Amounts the 2-decimal ledger cannot represent are refused visibly (failed
   deposit row + compliance alert), never silently dropped.

### 2.3 Withdrawals and fee sweeps (outbound USDC)

`sendUsdc()` resolves the wallet's USDC `tokenId` and calls
`POST /v1/w3s/developer/transactions/transfer`. Gas is sponsored by the wallet
set's Gas Station policy. Withdrawals only go to the investor's own saved
cash-out address. Funds are held in an inflight ledger transaction until the
`transactions.outbound` webhook reports a terminal state: success commits it,
failure voids it and releases the funds.

### 2.4 Asset escrow

Each USDC-raising asset gets its own Circle escrow wallets, so investor
subscriptions for different assets never share an address. Token issuance for
the asset runs on the Solana Token-2022 rail in this repository.

### 2.5 Reconciliation

A reconciliation job compares each investor's ledger balance with the on-chain
Circle wallet balance (`getUsdcBalance` / `getTokenBalance` pinned to the EURC
contract) and alerts on drift. It never auto-corrects.

## 3. Security properties

- **No secrets in code.** API key, entity secret and wallet-set id come from
  configuration; see [`.env.example`](../.env.example).
- **Single-use ciphertexts and idempotency keys** on every write.
- **Asymmetric webhook verification**, public keys cached per key id.
- **Fail closed everywhere** — unresolvable tokens, unknown wallets and
  non-terminal states are logged and never credited.
- **No silent no-ops on money movement** — unsupported operations throw.
- **Sandbox vs live** is the API-key prefix plus the blockchain id
  (`SOL-DEVNET` / `ARC-TESTNET` vs `SOL` / `ARC`); explorer links default to
  testnet, never silently to mainnet.

## 4. Arc and the planned Circle roadmap

| Phase | Scope | Circle product | Status |
|---|---|---|---|
| 0–1 | Arc testnet config; EURC wallet provisioning (`SCA` on `ARC-TESTNET`) | Wallets, Gas Station | ✅ Built |
| 2 | EURC wallet card, Arc explorer links, inbound crediting, reconciliation | Wallets, EURC, Webhooks | ✅ Built |
| Enable | Gas Station Arc policy (✅ testnet), flag on in sandbox (✅), first `SCA` wallet provisioned and 20 EURC faucet deposit credited end-to-end (✅ [tx](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) | Gas Station, EURC | ✅ Done (Dec 2026) |
| 3 | Treasury USDC Solana → Arc in batches (Solana domain 5 → Arc domain 26) | **CCTP V2** | Planned |
| 4 | USDC → EURC swap on Arc against platform treasury | StableFX (subject to approval) or Arc liquidity | Planned |
| 5 | Reverse flow EURC → USDC → Solana | CCTP V2 + FX | Planned |
| 6–7 | EURC as an asset's raise currency; EURC escrow, distributions, redemptions | Wallets on Arc, EURC | Planned |
| 8 | Security review, Arc mainnet, mainnet Gas Station policy with spend limits | Gas Station, Wallets | Planned |

Design decisions behind the plan:

- **Platform-balance model.** CCTP and FX run treasury-side, in batches, never
  per investor. Developer-controlled wallets cannot call the CCTP program on
  Solana, and this keeps the investor experience instant and the custody model
  unchanged.
- **Separate EURC wallet per investor on Arc**, alongside (not replacing) the
  Solana USDC wallet, in the same chain-agnostic wallet set.
- **One raise currency per asset**, fixed at listing.
- **Feature flag, default off** — USDC and local-currency behaviour is
  unchanged until EURC is switched on.

## 5. What is not published

Controllers and module wiring, the ledger client, persistence schema, AML and
alerting, the other payment-rail integrations, environment configuration and
the full internal design documents. Reviewers can request access to the
private repositories (see the [README](../README.md#requesting-access)).
