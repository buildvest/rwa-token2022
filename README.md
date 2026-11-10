# BuildVest — `rwa-token2022`

**Permissioned, fixed-supply, closable Solana Token-2022 mints for African real-world assets.**

> [!NOTE]
> **This is a public showcase repository.** BuildVest's full platform (NestJS
> backend, React frontend, infrastructure) lives in **private** repositories while
> we prepare for launch and complete regulatory review. This repo contains the
> Solana token rail extracted from those repos — runnable and tested where it can
> stand alone, plus read-only reference extracts of the services that orchestrate
> it. **Reviewers (including the Solana Foundation) can request access to the full
> private repositories** — see [Requesting access](#requesting-access).

| | |
|---|---|
| 🎥 **Walkthrough (Loom)** | https://www.loom.com/share/fbbdbdd7c1464dce837f7b227e55ae6a |
| 🧪 **Sandbox** | https://sandbox234.buildvest.net |
| 🌐 **Website** | https://buildvest.net |
| 🔗 **Network** | Solana **devnet** (mainnet gated on an external custody security review) |

---

## What BuildVest is

BuildVest lets investors buy fractional, on-chain ownership of **African
alternative assets** — Lagos real estate, infrastructure and fixed-income
instruments — priced in NGN or USDC.

For a global investor these are genuinely *exotic* assets: high-yield,
historically reachable only through local relationships, large ticket sizes,
opaque registries and slow transfer. BuildVest turns each asset into its own
Token-2022 mint, so ownership is a public, verifiable on-chain register while
the investor experience stays as simple as a fintech app (no seed phrases, no
SOL, no gas).

## Live devnet assets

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

## How the token rail works

| Decision | What it buys |
|---|---|
| **One Token-2022 mint per asset, decimals 0** | One token = one indivisible unit; a clean per-asset cap table on-chain. |
| **`DefaultAccountState(Frozen)`** | An on-chain KYC allowlist. Any account BuildVest didn't provision is born frozen, so leaked or mis-sent tokens are inert. |
| **Native `MetadataPointer` + `TokenMetadata`** | Name/symbol/URI on-chain, plus a `sha256` of the off-chain metadata to detect drift. No Metaplex dependency. |
| **`MintCloseAuthority`** | At end of life, ATAs and the mint are closed and the rent comes back. |
| **Fixed supply, minted once at TGE** | Supply = sold + reserved, minted after the sale closes. Unsold supply is never minted; afterwards supply only shrinks. |
| **Outbox for every on-chain write** | Unique idempotency keys and balance-evidence crash recovery — tokens can't be double-moved after a crash. |
| **Token leg before cash commit** | Secondary trades move tokens inside a reserved-cash window; failure voids the cash. Unwind happens on the side the platform fully controls. |
| **Four-way reconciliation** | Chain supply ↔ supply ledger ↔ cap table ↔ per-holder ATAs, with webhook anomaly alarms for any unexplained transaction. |
| **Sponsored gas** | A platform fee payer pays every fee and rent deposit; investors never touch SOL. |

Full design: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** (lifecycle,
wallet roles, settlement sequencing, supply ledger, reconciliation, rent recovery
and the V2 self-custody roadmap).

## Repository layout

```
src/                          runnable + tested
  solana-provider.interface.ts  provider contract (one method per on-chain op type)
  live-solana.provider.ts       Token-2022 implementation (same on-chain code as production)
  mock-solana.provider.ts       in-memory provider used for CI / flag-off environments
  signing/signing-port.ts       custody seam (production: KMS envelope encryption — not published)
  signing/local-keypair-signer.ts  devnet-only stand-in with the same shape
  utils/ata-recovery.ts         netted balance rule for crash recovery
  utils/rent-batch.ts           measured close-batch limits + transient-error retry
scripts/
  verify-mints.ts               read-only verification of the four devnet assets
  devnet-demo.ts                full lifecycle on devnet with a throwaway mint
test/                           unit tests (jest)
reference/                      read-only extracts of the orchestrating services (not compiled)
  backend/                      TGE, issuance, settlement, compliance, supply ledger, reconciliation, webhooks
  frontend/                     investor "Blockchain Records" tab + explorer utilities
docs/ARCHITECTURE.md
```

## Running it

Requires Node 20+.

```bash
npm install
npm run typecheck      # tsc --noEmit over src, scripts, tests
npm test               # 19 unit tests: lifecycle, recovery rule, batching, signer
npm run build          # emits dist/
npm run verify:mints   # read-only devnet verification of the four assets
npm run demo:devnet    # full lifecycle on devnet (needs a funded devnet fee payer)
```

`demo:devnet` creates a fresh mint and walks the full lifecycle:
create the mint → show that an unprovisioned account is born frozen → admit two
investors and run the TGE mint → secondary-trade transfer → compliance freeze
(transfer refused) and thaw → redemption burns → batch-close the ATAs → close the
mint. It then prints the explorer links and the SOL recovered. The public
devnet RPC faucet is closed, so either set `FEE_PAYER_KEYPAIR=/path/to/devnet-keypair.json`
or run once to generate `.devnet-fee-payer.json` (gitignored), fund the printed
address at https://faucet.solana.com, and re-run. Set `SOLANA_RPC_URL` to use a
different RPC endpoint.

## What is *not* in this repo, and why

| Excluded | Reason |
|---|---|
| KMS signing service, data-key cache, key registry | Custody internals; the `SigningPort` interface shows the shape. |
| Payment-rail, KYC and e-signature integrations | Third-party credentials and partner-specific logic. |
| Controllers, module wiring, cron jobs, webhook endpoint, wallet pre-funding | Platform plumbing that depends on the private schema and auth. |
| Prisma schema, environment config, deployment | Private infrastructure. |
| Regulatory filings and internal design-doc sections on custody threat models | Confidential. |

## Status (honest version)

- **Devnet only.** Mainnet is gated on an external security review of key custody.
- **Regulatory:** BuildVest is preparing its application under the Nigerian SEC's
  digital-asset framework (ARIP / VASP). **BuildVest is not yet licensed.**
  Nothing here is an offer of securities.
- Tokens are custodial at MVP. Self-custody, a transfer-hook compliance program,
  Squads-governed authorities and atomic token↔USDC settlement are the V2 roadmap
  ([ARCHITECTURE.md §9](docs/ARCHITECTURE.md#9-roadmap--v2)).

## Requesting access

The full private repositories (backend, frontend, infrastructure) are available
to grant reviewers and prospective partners on request. Open an issue in this
repository titled **"Access request"** with your GitHub username and
organisation, or contact us via [buildvest.net](https://buildvest.net).

## License

Copyright © BuildVest. **All rights reserved.** This code is published for
evaluation and review only. No licence is granted to use, copy, modify or
distribute it without written permission.
