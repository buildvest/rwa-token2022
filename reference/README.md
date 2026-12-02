# `reference/` — extracts from the private platform

These files are copied from BuildVest's private repositories so reviewers can
see how the token rail is orchestrated in production code. They are **not
compiled or tested here**: they import services that are intentionally not
published (Prisma schema, the Blnk cash-ledger client, the KMS signing service,
admin/notification modules). The only edits are the header comment and the
rewording of one reference to an internal engineering-rules file.

The runnable, tested core of the same rail lives in `../src` — the provider in
`src/live-solana.provider.ts` is the same on-chain code these services call.

## Circle stablecoin layer — `circle/`

Copied from BuildVest's private backend and investor app. The runnable, tested
equivalents are in `../src/circle`; the integration map is in
[`../docs/CIRCLE.md`](../docs/CIRCLE.md). The only edits are the header
comments, trimming the provider interface to its Circle contracts, and eliding
ledger posting / AML / notification code from the inbound-crediting extract.

| File | What to look at |
|---|---|
| `backend/circle-w3s.provider.ts` | Developer-controlled wallets: single-use entity-secret ciphertext, `EOA` wallets on Solana and `SCA` wallets on Arc, contract-pinned balances, gasless USDC transfer via Gas Station. |
| `backend/wallet-provider.interface.ts` | The `CircleProviderInterface` contract the platform codes against. |
| `backend/mock-circle.provider.ts` | Provider used in CI and when Circle is switched off. |
| `backend/circle-webhook.service.ts` (+ spec) | ECDSA P-256 verification of Circle v2 webhooks, public keys cached per key id; tests use a real key pair. |
| `backend/circle-inbound.extract.ts` | `handleCircleWebhook`, `creditCircleInboundDeposit` and `rejectNonEurcToken`: notification dedupe, terminal-state gate, USDC / pinned-EURC token checks, per-transaction idempotency, ledger-precision refusal. |
| `frontend/arc-explorer.ts` (+ test) | Arc explorer links in the investor app; testnet unless the wallet's chain is mainnet `ARC`. |

## Backend (NestJS) — `src/modules/tokenization/`

| File | What to look at |
|---|---|
| `tge.service.ts` | Token Generation Event: sale-closed / failed-raise guards, one outbox op per investment and per pre-allocation, job-scoped authority session, resumable distribution. |
| `issuance.service.ts` | The single idempotent issuance unit: outbox write → send → confirm, crash recovery by balance evidence (never re-send). |
| `token-settlement.service.ts` | Secondary-trade token leg inside the cash inflight window: token first, then commit cash or void. |
| `token-compliance.service.ts` | Freeze/thaw, pre-allocation claim release and expiry burn, redemption burns, and `recoverRent` (batched ATA closes + mint close). |
| `supply-ledger.service.ts` | `TKN_{assetId}` supply ledger: unissued / issued / reserved / burned. |
| `tokenization-reconciliation.service.ts` | Four-way chain ↔ ledger ↔ cap-table reconciliation, per-holder ATA checks; alerts, never auto-corrects. |
| `helius-webhook.service.ts` | Webhook ingestion: payloads are hints, always re-fetched; unknown signatures on watched addresses raise an anomaly alarm. |
| `ata-recovery.util.ts` | The netted balance rule used for crash recovery (pure version in `src/utils/ata-recovery.ts`). |

## Frontend (React) — investor asset page

| File | What to look at |
|---|---|
| `BlockchainRecordsTab.tsx` | The investor-facing "Blockchain Records" tab: mint state, supply, on-chain activity with explorer links, closed-mint handling. Deliberately renders **no fallback values** — absent data shows an explicit empty state. |
| `types.ts` | `MintState`, `BlockchainRecord`, `BlockchainActivityEvent` API types. |
| `solana-explorer.ts` (+ test) | Cluster-aware Solana Explorer / Solscan link builders. |

Excluded on purpose: the KMS signing service and data-key cache, controllers
and module wiring, the webhook controller, cron jobs, wallet pre-funding,
payment-rail and KYC integrations, environment configuration, and regulatory
documents.
