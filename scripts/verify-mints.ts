/**
 * Read-only verification of the BuildVest devnet asset mints.
 *
 *   npm run verify:mints
 *
 * Needs no wallet and no SOL. For each mint it checks, straight from the
 * chain: owner program is Token-2022, decimals 0, the expected extension set,
 * DefaultAccountState = Frozen, the metadata pointer is self-referential, and
 * the on-chain metadata carries the `sha256` + `assetId` fields.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import {
  AccountState,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  getDefaultAccountState,
  getExtensionTypes,
  getMetadataPointerState,
  getMint,
  getMintCloseAuthority,
  getTokenMetadata,
} from '@solana/spl-token';

export const DEVNET_ASSET_MINTS = [
  {
    label: 'A4 — US Tech PE Fund II',
    mint: 'GpWzhCJ5NqtSxMDexCjRECZng5XTszs8bCrvZmvg3T6H',
    expectedSupply: 5_000_000n,
  },
  {
    label: 'A5 — Lagos 4th Mainland Bridge',
    mint: '8MKsXT6LAxBX9WPvQ3TiEgBQ5ZaadSdaM955c5yUzH5Z',
    expectedSupply: 100_000n,
  },
  {
    label: 'A6 — Victoria Island Retail Hub',
    mint: 'Da5hKw9M7bKrvRVmbvAe1zFBSd4jXBnMr11vDDzyq5EN',
    expectedSupply: 80_000n,
  },
  {
    label: 'A8 — Lekki Phase II Housing',
    mint: '91WgwBMuTrq5suWWALd1dXJ4VenEoUudm4UZ4M91P9Nx',
    expectedSupply: 45_000n,
  },
];

const REQUIRED_EXTENSIONS = [
  ExtensionType.MetadataPointer,
  ExtensionType.TokenMetadata,
  ExtensionType.DefaultAccountState,
  ExtensionType.MintCloseAuthority,
];

async function main(): Promise<void> {
  const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
  const connection = new Connection(rpcUrl, 'confirmed');
  let failures = 0;
  let totalSupply = 0n;

  for (const asset of DEVNET_ASSET_MINTS) {
    const pk = new PublicKey(asset.mint);
    const checks: [string, boolean, string][] = [];
    const info = await connection.getAccountInfo(pk);
    if (!info) {
      console.log(`\n✗ ${asset.label}  ${asset.mint}\n    account not found`);
      failures += 1;
      continue;
    }
    checks.push([
      'owner program is Token-2022',
      info.owner.equals(TOKEN_2022_PROGRAM_ID),
      info.owner.toBase58(),
    ]);

    const mint = await getMint(connection, pk, 'confirmed', TOKEN_2022_PROGRAM_ID);
    const extensions = getExtensionTypes(mint.tlvData);
    const metadata = await getTokenMetadata(connection, pk, 'confirmed', TOKEN_2022_PROGRAM_ID);
    const pointer = getMetadataPointerState(mint);
    const defaultState = getDefaultAccountState(mint);
    const closeAuthority = getMintCloseAuthority(mint);
    const extra = new Map(metadata?.additionalMetadata ?? []);

    checks.push(['decimals == 0', mint.decimals === 0, String(mint.decimals)]);
    checks.push([
      `supply == ${asset.expectedSupply.toLocaleString()}`,
      mint.supply === asset.expectedSupply,
      mint.supply.toLocaleString(),
    ]);
    checks.push([
      'extensions: MetadataPointer, TokenMetadata, DefaultAccountState, MintCloseAuthority',
      REQUIRED_EXTENSIONS.every((e) => extensions.includes(e)),
      extensions.map((e) => ExtensionType[e]).join(', '),
    ]);
    checks.push([
      'DefaultAccountState = Frozen (on-chain allowlist)',
      defaultState?.state === AccountState.Frozen,
      defaultState ? AccountState[defaultState.state] : 'missing',
    ]);
    checks.push([
      'metadata pointer is self-referential',
      !!pointer?.metadataAddress?.equals(pk),
      pointer?.metadataAddress?.toBase58() ?? 'missing',
    ]);
    checks.push([
      'mint close authority set',
      !!closeAuthority?.closeAuthority && !closeAuthority.closeAuthority.equals(PublicKey.default),
      closeAuthority?.closeAuthority?.toBase58() ?? 'missing',
    ]);
    checks.push([
      'freeze authority set and distinct from mint authority',
      !!mint.freezeAuthority && !!mint.mintAuthority && !mint.freezeAuthority.equals(mint.mintAuthority),
      `freeze=${mint.freezeAuthority?.toBase58() ?? 'none'}`,
    ]);
    checks.push([
      'metadata has sha256 + assetId fields',
      extra.has('sha256') && extra.has('assetId'),
      `assetId=${extra.get('assetId') ?? '?'} sha256=${(extra.get('sha256') ?? '?').slice(0, 12)}…`,
    ]);

    const ok = checks.every(([, pass]) => pass);
    if (!ok) failures += 1;
    totalSupply += mint.supply;
    console.log(
      `\n${ok ? '✓' : '✗'} ${asset.label}  —  ${metadata?.name ?? '?'} (${metadata?.symbol ?? '?'})`,
    );
    console.log(`    https://explorer.solana.com/address/${asset.mint}?cluster=devnet`);
    for (const [name, pass, detail] of checks) {
      console.log(`    ${pass ? '✓' : '✗'} ${name}  [${detail}]`);
    }
  }

  console.log(
    `\nCombined supply across ${DEVNET_ASSET_MINTS.length} mints: ${totalSupply.toLocaleString()} tokens`,
  );
  console.log(failures === 0 ? 'All mints verified.' : `${failures} mint(s) failed verification.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
