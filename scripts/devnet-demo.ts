/**
 * End-to-end devnet walkthrough of the BuildVest token lifecycle.
 *
 *   npm run demo:devnet
 *
 * Runs the same provider code the platform uses, against devnet, with a
 * throwaway in-memory signer in place of the platform's KMS custody:
 *
 *   1. create a Token-2022 mint (metadata + DefaultAccountState(Frozen) + MintCloseAuthority)
 *   2. prove the allowlist: an account we did NOT provision is born frozen and unusable
 *   3. admit two investors (create + thaw their ATAs) and run the TGE mint
 *   4. secondary-trade token leg (platform-signed transferChecked)
 *   5. compliance freeze → a transfer out of the frozen account is refused → thaw
 *   6. redemption: burn every holder balance to zero
 *   7. rent recovery: batch-close the token accounts, then close the mint
 *
 * Fee payer: set FEE_PAYER_KEYPAIR to a funded devnet keypair JSON file, or
 * let the script create `.devnet-fee-payer.json` (gitignored) and airdrop to
 * it. The public faucet is rate-limited — if the airdrop fails, fund the
 * printed address at https://faucet.solana.com and re-run. Net SOL cost is
 * just transaction fees: the rent deposits come back in step 7.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { LiveSolanaProvider } from '../src/live-solana.provider';
import { LocalKeypairSigner } from '../src/signing/local-keypair-signer';
import { SolanaKeyPurpose } from '../src/signing/signing-port';
import { chunk, clampBatchSize } from '../src/utils/rent-batch';

const ASSET_ID = 9001;
const ACTOR = 1;
const MIN_SOL = 0.05;
const FEE_PAYER_FILE = '.devnet-fee-payer.json';

const tx = (sig: string | null) =>
  sig ? `https://explorer.solana.com/tx/${sig}?cluster=devnet` : '(no tx — already in state)';
const step = (n: number, title: string) => console.log(`\n── ${n}. ${title} ${'─'.repeat(Math.max(0, 60 - title.length))}`);

function loadFeePayer(): Keypair {
  const path = process.env.FEE_PAYER_KEYPAIR || FEE_PAYER_FILE;
  if (existsSync(path)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
  }
  const kp = Keypair.generate();
  writeFileSync(FEE_PAYER_FILE, JSON.stringify(Array.from(kp.secretKey)));
  console.log(`Created throwaway devnet fee payer → ${FEE_PAYER_FILE}`);
  return kp;
}

async function main(): Promise<void> {
  const feePayer = loadFeePayer();
  const signer = new LocalKeypairSigner(feePayer);
  const provider = new LiveSolanaProvider(
    { rpcUrl: process.env.SOLANA_RPC_URL, network: 'devnet' },
    signer,
  );
  const connection = provider.getConnection();

  // ── 0. Fund the gas station ────────────────────────────────────────────────
  let balance = await provider.getBalanceSol(feePayer.publicKey.toBase58());
  console.log(`Fee payer ${feePayer.publicKey.toBase58()} has ${balance} SOL`);
  if (balance < MIN_SOL) {
    try {
      const sig = await connection.requestAirdrop(feePayer.publicKey, LAMPORTS_PER_SOL);
      await connection.confirmTransaction(sig, 'confirmed');
      balance = await provider.getBalanceSol(feePayer.publicKey.toBase58());
      console.log(`Airdropped → ${balance} SOL`);
    } catch (error) {
      console.error(
        `\nAirdrop failed (${(error as Error).message}).\n` +
          `Fund ${feePayer.publicKey.toBase58()} at https://faucet.solana.com (devnet) and re-run.`,
      );
      process.exitCode = 1;
      return;
    }
  }
  const startLamports = await connection.getBalance(feePayer.publicKey);

  const mintAuth = await signer.ensureKey(SolanaKeyPurpose.MINT_AUTHORITY, { assetId: ASSET_ID });
  const freezeAuth = await signer.ensureKey(SolanaKeyPurpose.FREEZE_AUTHORITY, { assetId: ASSET_ID });
  const alice = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 101 });
  const bob = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 102 });

  // ── 1. Mint ───────────────────────────────────────────────────────────────
  step(1, 'Create the Token-2022 asset mint');
  const metadataJson = JSON.stringify({ assetId: ASSET_ID, name: 'BuildVest Demo Asset', currency: 'USD' });
  const { mintAddress, signature: mintSig } = await provider.createAssetMint({
    assetId: ASSET_ID,
    name: 'BuildVest Demo Asset',
    symbol: 'BVDEMO',
    metadataUri: 'https://example.com/buildvest-demo-asset.json',
    metadataSha256: createHash('sha256').update(metadataJson).digest('hex'),
    mintAuthority: mintAuth.publicKey,
    freezeAuthority: freezeAuth.publicKey,
    actorUserId: ACTOR,
  });
  console.log(`Mint ${mintAddress}\n  https://explorer.solana.com/address/${mintAddress}?cluster=devnet\n  ${tx(mintSig)}`);

  const withAuthorities = <T>(
    purposes: SolanaKeyPurpose[],
    reason: string,
    fn: (a: Map<SolanaKeyPurpose, Keypair>) => Promise<T>,
  ) => signer.withAuthoritySession({ assetId: ASSET_ID, purposes, actorUserId: ACTOR, reason }, fn);

  // ── 2. Allowlist proof ────────────────────────────────────────────────────
  step(2, 'An account we did not provision is born frozen');
  const outsider = Keypair.generate();
  const outsiderAta = getAssociatedTokenAddressSync(
    new PublicKey(mintAddress), outsider.publicKey, false, TOKEN_2022_PROGRAM_ID,
  );
  const createOutsiderSig = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(
        feePayer.publicKey, outsiderAta, outsider.publicKey, new PublicKey(mintAddress), TOKEN_2022_PROGRAM_ID,
      ),
    ),
    [feePayer],
    { commitment: 'confirmed' },
  );
  const outsiderAccount = await getAccount(connection, outsiderAta, 'confirmed', TOKEN_2022_PROGRAM_ID);
  console.log(`Outsider ATA ${outsiderAta.toBase58()} isFrozen=${outsiderAccount.isFrozen}\n  ${tx(createOutsiderSig)}`);
  if (!outsiderAccount.isFrozen) throw new Error('DefaultAccountState(Frozen) did not apply');

  // ── 3. Admission + TGE ────────────────────────────────────────────────────
  step(3, 'Admit investors (create + thaw ATAs) and run the TGE mint');
  const allocations: [typeof alice, bigint][] = [[alice, 1_000n], [bob, 400n]];
  const atas = new Map<string, string>();
  await withAuthorities(
    [SolanaKeyPurpose.MINT_AUTHORITY, SolanaKeyPurpose.FREEZE_AUTHORITY],
    'demo TGE',
    async (authorities) => {
      const signers = {
        feePayer,
        mintAuthority: authorities.get(SolanaKeyPurpose.MINT_AUTHORITY),
        freezeAuthority: authorities.get(SolanaKeyPurpose.FREEZE_AUTHORITY),
      };
      for (const [investor, amount] of allocations) {
        const { ataAddress, signature } = await provider.ensureThawedAta({
          mintAddress, ownerAddress: investor.publicKey, signers,
        });
        atas.set(investor.publicKey, ataAddress);
        console.log(`Admitted ${investor.publicKey} → ATA ${ataAddress}\n  ${tx(signature)}`);
        const minted = await provider.mintTo({ mintAddress, destinationAta: ataAddress, amount, signers });
        console.log(`  minted ${amount}  ${tx(minted.signature)}`);
      }
    },
  );
  console.log(`On-chain supply: ${await provider.getMintSupply(mintAddress)}`);

  // ── 4. Secondary trade ────────────────────────────────────────────────────
  step(4, 'Secondary-trade token leg: Alice → Bob, 250');
  const aliceAta = atas.get(alice.publicKey)!;
  const bobAta = atas.get(bob.publicKey)!;
  const trade = await signer.withKeypair(alice.id, (aliceKp) =>
    provider.transferTokens({
      mintAddress, sourceAta: aliceAta, destinationAta: bobAta, sourceOwner: alice.publicKey,
      amount: 250n, signers: { feePayer, sourceOwner: aliceKp },
    }),
  );
  console.log(`  ${tx(trade.signature)}`);
  console.log(`Alice ${await provider.getTokenBalance(aliceAta)}, Bob ${await provider.getTokenBalance(bobAta)}`);

  // ── 5. Compliance freeze ──────────────────────────────────────────────────
  step(5, 'Compliance freeze on Bob, refused transfer, thaw');
  await withAuthorities([SolanaKeyPurpose.FREEZE_AUTHORITY], 'demo compliance hold', async (authorities) => {
    const signers = { feePayer, freezeAuthority: authorities.get(SolanaKeyPurpose.FREEZE_AUTHORITY) };
    const frozen = await provider.setAccountFrozen({ mintAddress, ataAddress: bobAta, frozen: true, signers });
    console.log(`Frozen  ${tx(frozen.signature)}`);
    try {
      await signer.withKeypair(bob.id, (bobKp) =>
        provider.transferTokens({
          mintAddress, sourceAta: bobAta, destinationAta: aliceAta, sourceOwner: bob.publicKey,
          amount: 1n, signers: { feePayer, sourceOwner: bobKp },
        }),
      );
      throw new Error('transfer out of a frozen account unexpectedly succeeded');
    } catch (error) {
      if ((error as Error).message.includes('unexpectedly')) throw error;
      console.log('Transfer out of the frozen account was refused by the Token-2022 program ✓');
    }
    const thawed = await provider.setAccountFrozen({ mintAddress, ataAddress: bobAta, frozen: false, signers });
    console.log(`Thawed  ${tx(thawed.signature)}`);
    // The outsider account must be thawed before it can be closed in step 7.
    await provider.setAccountFrozen({ mintAddress, ataAddress: outsiderAta.toBase58(), frozen: false, signers });
  });

  // ── 6. Redemption burn ────────────────────────────────────────────────────
  step(6, 'Redemption: burn every holder balance');
  for (const investor of [alice, bob]) {
    const ata = atas.get(investor.publicKey)!;
    const amount = await provider.getTokenBalance(ata);
    const burned = await signer.withKeypair(investor.id, (kp) =>
      provider.burnTokens({
        mintAddress, sourceAta: ata, sourceOwner: investor.publicKey, amount,
        signers: { feePayer, sourceOwner: kp },
      }),
    );
    console.log(`Burned ${amount} from ${ata}  ${tx(burned.signature)}`);
  }
  console.log(`On-chain supply: ${await provider.getMintSupply(mintAddress)}`);

  // ── 7. Rent recovery ──────────────────────────────────────────────────────
  step(7, 'Rent recovery: batch-close ATAs, then close the mint');
  const destination = feePayer.publicKey.toBase58();
  const accounts = [
    { ataAddress: aliceAta, ownerAddress: alice.publicKey, keyId: alice.id as number | null },
    { ataAddress: bobAta, ownerAddress: bob.publicKey, keyId: bob.id as number | null },
    { ataAddress: outsiderAta.toBase58(), ownerAddress: outsider.publicKey.toBase58(), keyId: null },
  ];
  let recovered = 0;
  for (const batch of chunk(accounts, clampBatchSize())) {
    const owners = await Promise.all(
      batch.map((a) => (a.keyId === null ? outsider : signer.withKeypair(a.keyId, async (kp) => kp))),
    );
    for (const a of batch) recovered += (await provider.getAccountLamports(a.ataAddress)) ?? 0;
    const closed = await provider.closeTokenAccounts({
      mintAddress,
      accounts: batch.map(({ ataAddress, ownerAddress }) => ({ ataAddress, ownerAddress })),
      destination,
      signers: { feePayer, accountOwners: owners },
    });
    console.log(`Closed ${batch.length} account(s)  ${tx(closed.signature)}`);
  }
  recovered += (await provider.getAccountLamports(mintAddress)) ?? 0;
  const closedMint = await withAuthorities([SolanaKeyPurpose.MINT_AUTHORITY], 'demo close mint', (authorities) =>
    provider.closeMint({
      mintAddress, destination,
      signers: { feePayer, mintAuthority: authorities.get(SolanaKeyPurpose.MINT_AUTHORITY) },
    }),
  );
  console.log(`Closed mint  ${tx(closedMint.signature)}`);
  console.log(`Mint account now: ${(await provider.getAccountLamports(mintAddress)) === null ? 'gone ✓' : 'still open ✗'}`);

  const endLamports = await connection.getBalance(feePayer.publicKey);
  console.log(
    `\nRent recovered: ${recovered / LAMPORTS_PER_SOL} SOL. ` +
      `Net cost of the whole lifecycle: ${(startLamports - endLamports) / LAMPORTS_PER_SOL} SOL (fees only).`,
  );
  console.log(`Authority sessions opened: ${signer.sessionLog.map((s) => s.reason).join(' | ')}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
