# BuildVest asset-token rail — architecture

Public summary of BuildVest's internal Solana Token-2022 design document. Section
markers you will see in code comments (`§D`, `§F`, `T6.1`, …) refer to that
internal document; this file is the curated, public version of it.

> **Scope:** tokens only. Cash (NGN and USDC) never moves through the token
> rail — it lives in a double-entry ledger (Blnk) and the platform's payment
> rails. The chain is the **register of ownership**; every user-facing
> interaction stays cash-denominated and crypto-invisible.

---

## 1. Principles

1. **One mint per asset, `decimals = 0`.** A token is one indivisible unit of
   the asset. Fractionality lives in cash pricing, not token decimals.
2. **Permissioned by construction.** `DefaultAccountState(Frozen)` means any
   token account the platform did not provision is born frozen and inert —
   the on-chain KYC allowlist.
3. **Fixed supply.** Supply is minted exactly once, at the Token Generation
   Event (TGE), after the sale closes. Unsold supply is **never minted**.
   After TGE, supply only shrinks (expiry burns, redemption burns).
4. **Outbox, not fire-and-forget.** Every on-chain write is persisted with a
   unique idempotency key *before* it is sent, and recovered by balance
   evidence — never by blind re-sending.
5. **Drift is alarmed, never auto-corrected.** Reconciliation compares chain,
   ledger and cap table; mismatches page a human.
6. **Close the loop.** Every mint is created with `MintCloseAuthority`, so
   rent can be recovered at end of life.

## 2. Token-2022 design (§D)

| Extension | Why |
|---|---|
| **MetadataPointer + TokenMetadata** (self-pointing) | Name, symbol and URI on-chain without a second program. Additional fields: `assetId` and `sha256` of the off-chain metadata JSON, so storage drift is detectable. |
| **DefaultAccountState(Frozen)** | Every new token account starts frozen; only the per-asset freeze authority thaws accounts BuildVest provisions. Leaked or mis-sent tokens are inert. |
| **Freeze authority** (retained, separate key) | Thaw-on-provision, targeted compliance freeze, belt-and-braces for trading suspension. |
| **MintCloseAuthority** | Free at creation; the only way a mint can ever be closed and its rent recovered. |

**Deliberately not used at MVP, with reasons:**

- **Metaplex** — Token-2022 native metadata does the job with one program and
  no extra SDK.
- **Transfer hook** — needs a deployed program; while every transfer is
  platform-signed, policy is enforced at the signer. It becomes the right tool
  the moment self-custody exists (see §9).
- **Permanent delegate / clawback** — the platform holds every holder key in
  the custodial model, so a "skeleton key" authority adds risk for no gain.
- **Transfer fee** — fees are charged in cash, not token units.
- Confidential transfer, interest-bearing, CPI guard — no requirement.

## 3. Wallet architecture (§C)

One key registry; a wallet *is* a keypair row (public key + KMS-wrapped secret +
purpose + scope).

| Role | Scope | Holds | Signs |
|---|---|---|---|
| `FEE_PAYER` | global | SOL only | every transaction (gas station) |
| `INVESTOR` | one per investor | that investor's ATAs, across all assets | transfers/burns from its ATAs |
| `MINT_AUTHORITY` | per asset | nothing | `mintTo`, metadata updates, `closeMint` |
| `FREEZE_AUTHORITY` | per asset | nothing | thaw / freeze |
| `TREASURY` | per asset | empty by default | (reserved for future flows) |
| `RESERVED_HOLDING` | per asset | pre-minted, not-yet-claimed pre-allocations | claim transfers, expiry burns |

One wallet per investor (not per investor-per-asset): ATAs already isolate
assets under one owner, so extra keys would only multiply rent and
reconciliation rows. Investors never see SOL, ATAs or rent — the fee payer
sponsors everything.

The KMS envelope-encryption signing service is **not** in this repo. The
`SigningPort` interface in `src/signing/` is its exact shape; authority keys are
only ever lent to a closure inside a job-scoped, audit-logged
*authority session*.

## 4. Lifecycle (§B)

```mermaid
flowchart LR
  L[Listing] --> R[Raise<br/>cash only, no chain]
  R --> C{Sale closed?}
  C -- failed raise --> X[Refunds, no mint]
  C -- yes --> T[TGE<br/>create mint, thaw ATAs,<br/>mint entitlements,<br/>mint reserved to RESERVED_HOLDING]
  T --> S[Secondary trades<br/>token leg first, then cash]
  T --> P[Pre-allocation claim<br/>transfer reserved→investor]
  T --> E[Pre-allocation expiry<br/>burn from RESERVED_HOLDING]
  S --> D[Redemption<br/>cash payout, then burn]
  D --> RR[Rent recovery<br/>close ATAs in batches ≤7,<br/>then close mint]
```

- **TGE** (`reference/backend/tge.service.ts`): refuses an open sale and a
  failed raise. One outbox op per investment (`tge_mint_inv_{id}`) and one per
  pre-allocation (`tge_mint_prealloc_{id}`), so every token is attributable to
  a row. TGE completes only when every op is confirmed; partial failure is
  retryable.
- **Claim** = `TRANSFER` reserved-holding → claimant ATA (`claim_release_{id}`),
  supply unchanged. **Expiry** = `BURN` from reserved-holding, supply shrinks.
- **Redemption**: suspend trading → cash payouts → burn each balance → close.

## 5. Cash/token settlement (§F)

Two primitives:

1. **Ledger inflight** — reserve cash, then commit or void.
2. **`OnchainOperation` outbox** — PENDING (unique `idempotencyKey`) →
   SUBMITTED (+signature) → CONFIRMED (+fee lamports) or FAILED/ABANDONED.

**Secondary trade** (`reference/backend/token-settlement.service.ts`):

```mermaid
sequenceDiagram
  participant B as Buyer cash
  participant L as Ledger (inflight)
  participant O as Outbox
  participant S as Solana
  B->>L: reserve buyer cash (inflight)
  L->>O: enqueue trade_transfer_{tradeId}
  O->>S: transferChecked seller ATA → buyer ATA
  alt confirmed
    S-->>O: CONFIRMED
    O->>L: commit cash, swap cap-table rows, trade COMPLETED
  else failed / abandoned
    S-->>O: FAILED
    O->>L: void inflight, trade FAILED
  end
```

**Why token first, then cash?** A committed cash leg with a failed token leg is
a refund problem with an external rail. A confirmed token leg with a voided cash
leg is a platform-signed reversal — the platform holds both wallet keys. Unwind
on the side you fully control. The token leg is identical whether the cash leg
is NGN or USDC.

**Crash recovery** (`src/utils/ata-recovery.ts`): if a process dies between
"sent" and "recorded", the op is confirmed **without re-sending** when the
destination ATA's on-chain balance already covers the *net* of every confirmed
op touching it plus this op's amount. Netting (inbound − outbound − burns)
matters: counting inbound alone under-estimates on an active trader's wallet,
and a recovery miss is the one path that could double-move tokens.
`test/ata-recovery.spec.ts` demonstrates exactly that case.

## 6. Supply ledger (§J)

A dedicated token ledger mirrors supply as balances of currency `TKN_{assetId}`:

| Bucket | Meaning |
|---|---|
| `unissued` | source of all supply; the only bucket allowed to go negative |
| `issued` | held by investors |
| `reserved` | pre-minted for named pre-allocations, not yet claimed |
| `burned` | expired or redeemed |

TGE: `unissued → issued` and `unissued → reserved`. Claim: `reserved → issued`.
Expiry: `reserved → burned`. So the books always balance and every token has a
reason to exist (`reference/backend/supply-ledger.service.ts`).

## 7. Reconciliation & monitoring (§H, §L)

`reference/backend/tokenization-reconciliation.service.ts` runs four-way checks per asset:

- on-chain mint supply == ledger `issued + reserved`
- ledger `issued` == Σ cap-table `TokenHolding`
- |`unissued`| == `issued + reserved + burned`
- ledger `reserved` == Σ outstanding pre-allocations
- per holder: on-chain ATA balance == cap-table row

Mismatches raise an alert; nothing auto-corrects.

**Webhooks** (`reference/backend/helius-webhook.service.ts`): the watch set is
only the asset mints plus the fee payer. Any transaction touching them with no
matching outbox signature is an **anomaly alarm** (with an 8-second grace
window for the webhook-vs-local-insert race). Webhook payloads are treated as
hints and always re-fetched from RPC before acting.

## 8. Rent recovery (end of life)

`reference/backend/token-compliance.service.ts` → `recoverRent`:

- Only for fully redeemed assets; idempotent and resumable.
- Closes every zero-balance ATA (including `RESERVED_HOLDING`) in batches, then
  the mint. Rent returns to the fee payer, which paid it.
- **Batch size is measured, not guessed** (`src/utils/rent-batch.ts`): each
  closed account costs 135 bytes of a 1,232-byte transaction. 7 accounts
  serialise to 1,111 bytes and land; 8 come to 1,246 and are refused. The
  default is 6, leaving room for a priority-fee instruction.
- Transient RPC failures (e.g. `Blockhash not found`, seen on devnet) are
  retried; chain-level refusals are not.
- The mint address is never cleared from the record — the closing transaction
  becomes the durable artefact the investor UI links to
  (`reference/frontend/BlockchainRecordsTab.tsx`).
- Measured on devnet: ~0.00207 SOL per ATA, ~0.0049 SOL per mint.

## 9. Roadmap — V2

| Phase | What | Notes |
|---|---|---|
| 0 | Legal & security gate | Regulatory approval for self-custody; external security review of custody before mainnet. |
| 1 | Verified linked wallet | Sign-In-With-Solana ownership proof, address screening, Solana Pay for USDC deposits — tokens remain custodial. |
| 2 | Export to self-custody (existing mints) | Thaw-on-verify for the investor's own wallet; re-freeze if screening later fails. |
| 3 | New mint profile | **Transfer hook** (allowlist + lockups enforced on-chain, because the platform is no longer the only signer), permanent delegate for court-ordered recovery, **Squads multisig** over mint/freeze authorities. |
| 4 | Atomic settlement | A program swapping asset token ↔ USDC in one transaction (DvP), removing the custodial settlement window for USDC trades. |
| — | Revoke mint authority | After the claims window closes, turning "supply can never grow" from policy into a cryptographic guarantee. |
