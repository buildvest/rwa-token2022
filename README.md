# Vest Thesis — BuildVest reference implementation

**Stablecoin-native infrastructure for real-world-asset investing in emerging
markets — proven first in Nigeria through BuildVest.**

> [!NOTE]
> **This is a public showcase repository.** The full platform (NestJS backend,
> React frontend, infrastructure) lives in **private** repositories while
> BuildVest completes regulatory review. This repo contains the parts that are
> safe to publish: the **Circle stablecoin layer** (USDC wallets, Gas Station,
> webhooks, EURC on Arc) and the **Solana Token-2022 asset-token rail** —
> runnable and tested where they stand alone, plus read-only extracts of the
> production services. **Regulatory/Grant/VC reviewers can request access to the private
> repositories** — see [Requesting access](#requesting-access).

| | |
|---|---|
| 🏢 **Vest Thesis** | https://vestthesis.com |
| 🏗️ **BuildVest** | https://buildvest.net |
| 🧪 **BuildVest sandbox** | https://sandbox234.buildvest.net |
| 🎥 **Token-rail walkthrough (Loom)** | https://www.loom.com/share/fbbdbdd7c1464dce837f7b227e55ae6a |
| 💵 **Circle integration map** | [docs/CIRCLE.md](docs/CIRCLE.md) |
| 🔗 **Networks** | Solana **devnet** (USDC + Token-2022) · Arc **testnet** (EURC, live in sandbox) |
| 🟣 **Arc testnet evidence** | Circle wallet [`0x7451…0f9b`](https://explorer.testnet.arc.io/address/0x7451377b0a53d36004f0b522acd697407d6d0f9b) · funding tx [`0x71e4…13a5`](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5) |

---

## What Vest Thesis is

**Vest Thesis Inc.** is a US fintech infrastructure company. It builds the
developer-first APIs and white-label technology that let locally licensed
operators create, run and administer digital investment businesses backed by
real-world assets in emerging markets — investor onboarding, asset records and
double-entry ledgering, a stablecoin layer built on Circle (USDC, Wallets, Gas
Station, EURC on Arc) and on-chain asset tokens.

Vest Thesis is infrastructure — not a broker, fund manager, custodian, exchange
or issuer. Regulated investment activity is conducted by locally authorised
operators under their own permissions.

> **Vest Thesis builds the infrastructure. Local operators run the investment
> businesses. BuildVest is where we prove it.**

## What BuildVest is

**BuildVest (Nigeria)** is the first operating subsidiary and the first
implementation and market of the Vest Thesis stack — a first-party operator
that is the live proving ground for the platform.

BuildVest lets investors buy fractional, on-chain ownership of **African
alternative assets** — Lagos real estate, infrastructure and fixed-income
instruments — funded in NGN or USDC.

For a global investor these are genuinely *exotic* assets: high-yield,
historically reachable only through local relationships, large ticket sizes,
opaque registries and slow transfer. BuildVest turns each asset into its own
Token-2022 mint, so ownership is a public, verifiable on-chain register, while
the investor experience stays as simple as a fintech app: Circle-custodied USDC
wallets, no seed phrases, no SOL and no gas.

```mermaid
flowchart TB
    VT["<b>Vest Thesis Inc.</b> (US)<br/>Core API · stablecoin layer · records & ledger · white-label"]
    BV["<b>BuildVest</b> (Nigeria)<br/>first operator & proving ground"]
    OP["Future licensed operators<br/>Africa + GCC"]
    VT --> BV
    VT -.-> OP
```

The roadmap is **Prove** (BuildVest in Nigeria) → **Productise** (multi-tenant
APIs and white-label under Vest Thesis) → **Expand** (licensed partners across
Africa and the GCC). Every capability in this repository is built once in the
Vest Thesis stack and exercised first by BuildVest.

## Architecture

```mermaid
flowchart LR
    subgraph Experience["Partner experiences"]
        APP["BuildVest investor app<br/>KYC → Fund → Invest → Own → Earn/Redeem"]
    end
    subgraph Core["Vest Thesis core API"]
        WAL["Wallet service<br/>(cash ledger, inflight holds)"]
        WH["Circle webhook endpoint<br/>ECDSA verify → inbound credit policy"]
        TOK["Tokenization service<br/>TGE · settlement · compliance"]
        REC["Reconciliation<br/>ledger ↔ chain"]
    end
    subgraph Circle["Circle"]
        W3S["Developer-controlled wallets (W3S)"]
        GS["Gas Station"]
        NOTIF["Webhook notifications"]
        CCTP["CCTP V2 (planned)"]
    end
    subgraph Chains["Chains"]
        SOL["Solana<br/>USDC wallets (EOA) · Token-2022 asset mints"]
        ARC["Arc<br/>EURC wallets (SCA)"]
    end
    APP --> WAL
    WAL -- "create wallet · balances · send USDC" --> W3S
    W3S --> SOL
    W3S --> ARC
    GS -. "sponsors gas" .-> W3S
    NOTIF -- "transactions.inbound / outbound" --> WH
    WH --> WAL
    REC --> W3S
    TOK -- "fee payer + custodial signing" --> SOL
    CCTP -. "treasury USDC Solana → Arc" .-> ARC
```

## Circle integrations

Circle is the stablecoin layer of the Vest Thesis stack. In BuildVest, every
investor's USDC cash balance sits in a Circle developer-controlled wallet, gas
is sponsored by Circle Gas Station, and Circle webhooks drive deposit crediting
and withdrawal settlement. Full detail, flows and security properties:
**[docs/CIRCLE.md](docs/CIRCLE.md)**.

| Circle product | What BuildVest uses it for | Status | Code |
|---|---|---|---|
| **USDC** | Investor cash balances, deposits, withdrawals, per-asset escrow | Live on Solana devnet | [`src/circle/circle-w3s.provider.ts`](src/circle/circle-w3s.provider.ts), [`src/circle/inbound-credit-policy.ts`](src/circle/inbound-credit-policy.ts) |
| **Wallets** (developer-controlled) | One custodial wallet per investor, created at KYC approval; no seed phrases | Live on `SOL-DEVNET`; first `ARC-TESTNET` wallet provisioned and funded ([tx](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) | [`src/circle/circle-w3s.provider.ts`](src/circle/circle-w3s.provider.ts) |
| **Gas Station** | Investors never hold SOL or pay gas; `SCA` wallets on Arc so gas is sponsored there too | Live (Solana); Arc testnet policy enabled | [`src/circle/circle-w3s.provider.ts`](src/circle/circle-w3s.provider.ts) (`sendUsdc`, `createWallet`) |
| **Webhooks** | ECDSA-verified `transactions.inbound` / `outbound` notifications credit deposits and settle withdrawals | Live | [`src/circle/circle-webhook-verifier.ts`](src/circle/circle-webhook-verifier.ts) |
| **EURC on Arc** | Second stablecoin wallet per investor; contract-pinned crediting; Arc explorer links | Live on Arc testnet (sandbox): 20 EURC deposit credited ([tx](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) | [`src/circle/inbound-credit-policy.ts`](src/circle/inbound-credit-policy.ts), [`src/circle/arc-explorer.ts`](src/circle/arc-explorer.ts) |
| **CCTP V2** | Treasury USDC Solana → Arc, in batches | Planned | [docs/CIRCLE.md §4](docs/CIRCLE.md#4-arc-and-the-planned-circle-roadmap) |

The production originals of the same code (NestJS service, webhook service and
its tests, the inbound-crediting methods and the investor-app Arc explorer
utility) are in [`reference/circle/`](reference/circle).

## Asset-token rail (Solana Token-2022)

Each asset is its own Token-2022 mint, so ownership is a public, verifiable
on-chain register while the investor experience stays as simple as a fintech
app (no seed phrases, no SOL, no gas).

### Live devnet assets

Four test assets have been through the full TGE flow on devnet. Each is its own
Token-2022 mint with `decimals = 0` and the extension set described below.

| # | Asset | Mint address | Supply |
|---|---|---|---:|
| A4 | US Tech PE Fund II | [`GpWzhCJ5NqtSxMDexCjRECZng5XTszs8bCrvZmvg3T6H`](https://explorer.solana.com/address/GpWzhCJ5NqtSxMDexCjRECZng5XTszs8bCrvZmvg3T6H?cluster=devnet) | 5,000,000 |
| A5 | Lagos 4th Mainland Bridge | [`8MKsXT6LAxBX9WPvQ3TiEgBQ5ZaadSdaM955c5yUzH5Z`](https://explorer.solana.com/address/8MKsXT6LAxBX9WPvQ3TiEgBQ5ZaadSdaM955c5yUzH5Z?cluster=devnet) | 100,000 |
| A6 | Victoria Island Retail Hub | [`Da5hKw9M7bKrvRVmbvAe1zFBSd4jXBnMr11vDDzyq5EN`](https://explorer.solana.com/address/Da5hKw9M7bKrvRVmbvAe1zFBSd4jXBnMr11vDDzyq5EN?cluster=devnet) | 80,000 |
| A8 | Lekki Phase II Housing | [`91WgwBMuTrq5suWWALd1dXJ4VenEoUudm4UZ4M91P9Nx`](https://explorer.solana.com/address/91WgwBMuTrq5suWWALd1dXJ4VenEoUudm4UZ4M91P9Nx?cluster=devnet) | 45,000 |
| | **Combined** | | **5,225,000** |

Verify them yourself, read-only, straight from the chain (no wallet or SOL needed):

```bash
npm install
npm run verify:mints
```

It checks, for every mint: Token-2022 program ownership, decimals 0, supply, the
extension set, `DefaultAccountState = Frozen`, a self-referential metadata
pointer, a close authority, a freeze authority distinct from the mint authority,
and the `assetId` + `sha256` metadata fields.

### How the token rail works

| Decision | What it buys |
|---|---|
| **One Token-2022 mint per asset, decimals 0** | One token = one indivisible unit; a clean per-asset cap table on-chain. |
| **`DefaultAccountState(Frozen)`** | An on-chain KYC allowlist. Any account BuildVest didn't provision is born frozen, so leaked or mis-sent tokens are inert. |
| **Native `MetadataPointer` + `TokenMetadata`** | Name/symbol/URI on-chain, plus a `sha256` of the off-chain metadata to detect drift. No Metaplex dependency. |
| **`MintCloseAuthority`** | At end of life, ATAs and the mint are closed and the rent comes back. |
| **Fixed supply, minted once at TGE** | Supply = sold + reserved, minted after the sale closes. Unsold supply is never minted; afterwards supply only shrinks. |
| **Outbox for every on-chain write** | Unique idempotency keys and balance-evidence crash recovery — tokens can't be double-moved after a crash. |
| **Token leg before cash commit** | Secondary trades move tokens inside a reserved-cash window (USDC or NGN); failure voids the cash. Unwind happens on the side the platform fully controls. |
| **Four-way reconciliation** | Chain supply ↔ supply ledger ↔ cap table ↔ per-holder ATAs, with webhook anomaly alarms for any unexplained transaction. |
| **Sponsored gas** | A platform fee payer pays every fee and rent deposit; investors never touch SOL. |

Full design: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** (lifecycle,
wallet roles, settlement sequencing, supply ledger, reconciliation, rent recovery
and the V2 self-custody roadmap).

## Repository layout

```
src/                            runnable + tested
  circle/                         Circle stablecoin layer
    circle-w3s.provider.ts          developer-controlled wallets: create (EOA/SCA), balances, gasless USDC send
    circle-webhook-verifier.ts      ECDSA P-256 webhook signature verification
    inbound-credit-policy.ts        fail-closed rules for crediting inbound USDC / EURC
    arc-explorer.ts                 Arc explorer links (testnet by default)
    mock-circle.provider.ts         in-memory provider for CI / flag-off environments
  solana-provider.interface.ts    Token-2022 provider contract (one method per on-chain op type)
  live-solana.provider.ts         Token-2022 implementation (same on-chain code as production)
  mock-solana.provider.ts         in-memory provider used for CI / flag-off environments
  signing/                        custody seam (production: KMS envelope encryption — not published)
  utils/                          crash-recovery rule, rent batching, address helpers
scripts/
  verify-mints.ts                 read-only verification of the four devnet assets
  devnet-demo.ts                  full token lifecycle on devnet with a throwaway mint
test/                           unit tests (jest)
reference/                      read-only extracts of the production services (not compiled)
  circle/                         Circle W3S provider, webhook service, inbound crediting, Arc explorer
  backend/                        TGE, issuance, settlement, compliance, supply ledger, reconciliation
  frontend/                       investor "Blockchain Records" tab + explorer utilities
docs/
  CIRCLE.md                       Circle integration map, flows, Arc roadmap
  ARCHITECTURE.md                 token-rail design
```

## Running it

Requires Node 20+.

```bash
npm install
npm run typecheck      # tsc --noEmit over src, scripts, tests
npm test               # 38 unit tests: Circle wallets, webhooks, crediting rules, token lifecycle
npm run build          # emits dist/
npm run verify:mints   # read-only devnet verification of the four assets
npm run demo:devnet    # full token lifecycle on devnet (needs a funded devnet fee payer)
```

The Circle tests need no Circle account: they inject a fake HTTP client and use
real RSA and ECDSA key pairs, so entity-secret encryption and webhook signature
verification are exercised for real. To call Circle's sandbox, copy
[`.env.example`](.env.example) and supply your own `TEST_API_KEY`, entity
secret and wallet set.

`demo:devnet` creates a fresh mint and walks the full lifecycle:
create the mint → show that an unprovisioned account is born frozen → admit two
investors and run the TGE mint → secondary-trade transfer → compliance freeze
(transfer refused) and thaw → redemption burns → batch-close the ATAs → close the
mint. It then prints the explorer links and the SOL recovered. The public
devnet RPC faucet is closed, so either set `FEE_PAYER_KEYPAIR=/path/to/devnet-keypair.json`
or run once to generate `.devnet-fee-payer.json` (gitignored), fund the printed
address at https://faucet.solana.com, and re-run. Set `SOLANA_RPC_URL` to use a
different RPC endpoint.

## Roadmap and milestones

| Milestone | What exists at completion | Circle product | Target | Success metric |
|---|---|---|---|---|
| M1 — EURC on Arc testnet | EURC flag on in sandbox; investors provisioned with `SCA` EURC wallets on `ARC-TESTNET`; deposits credited end-to-end | Wallets, Gas Station, EURC | ✅ **Done — Dec 2026** | First `SCA` wallet provisioned; 20 EURC faucet deposit credited to the investor's EURC balance ([tx](https://explorer.testnet.arc.io/tx/0x71e48e9a0fa6d99353ea77ae33533a671c6e1f3a88d62dab39a560ad43c813a5)) |
| M2 — CCTP V2 treasury bridge | Batched treasury USDC transfers Solana → Arc with reconciliation | CCTP V2, USDC | Q1–Q2 2027 | Bridged balances reconcile to the ledger with zero unexplained drift |
| M3 — USDC ↔ EURC and EURC raises | Investor swaps against platform treasury; assets can raise in EURC with EURC escrow | EURC, Wallets (Arc) | Q1–Q2 2027 (parallel with M2) | First EURC-denominated asset raise completed on testnet |
| M4 — Audit and Arc mainnet | External security review of custody and Circle flows; mainnet Gas Station policy with spend limits; Arc mainnet launch | Wallets, Gas Station, USDC, EURC | Q3 2027 | Audit findings resolved; first mainnet deposits on Arc |

Targets are planning estimates and depend on regulatory approval in Nigeria.

## What is *not* in this repo, and why

| Excluded | Reason |
|---|---|
| KMS signing service, data-key cache, key registry | Custody internals; the `SigningPort` interface shows the shape. |
| Circle API keys, entity secret, wallet-set ids | Secrets; supplied via configuration only. |
| Other payment-rail, KYC and e-signature integrations | Third-party credentials and partner-specific logic. |
| Controllers, module wiring, cron jobs, cash-ledger client, wallet pre-funding | Platform plumbing that depends on the private schema and auth. |
| Prisma schema, environment config, deployment | Private infrastructure. |
| Regulatory filings and internal design-doc sections on custody threat models | Confidential. |

## Status

- **Testnets only.** Solana devnet and Arc testnet. Mainnet is gated on an
  external security review of key custody.
- **Regulatory:** BuildVest is preparing its application under the Nigerian
  SEC's digital-asset framework (ARIP / VASP). **SEC Nigeria licensing is in
  progress; BuildVest is not yet licensed.** Nothing here is an offer of
  securities or a solicitation.
- **Vest Thesis is a technology provider.** Regulated investment activity is
  conducted by locally authorised operators under their own permissions.
- Tokens and stablecoin balances are custodial at MVP. Self-custody, a
  transfer-hook compliance program, Squads-governed authorities and atomic
  token↔USDC settlement are on the V2 roadmap
  ([ARCHITECTURE.md §9](docs/ARCHITECTURE.md#9-roadmap--v2)).

## Requesting access

The full private repositories (backend, frontend, infrastructure) are available
to grant reviewers and prospective partners on request. Open an issue in this
repository titled **"Access request"** with your GitHub username and
organisation, or email **corporate@vestthesis.com**.

## License

Copyright © Vest Thesis Inc. and BuildVest. **All rights reserved.** This code
is published for evaluation and review only. No licence is granted to use,
copy, modify or distribute it without written permission.
