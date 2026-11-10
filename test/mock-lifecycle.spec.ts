import { MockSolanaProvider, MOCK_ATA_RENT_LAMPORTS, MOCK_MINT_RENT_LAMPORTS } from '../src/mock-solana.provider';
import { isRealSolanaAddress } from '../src/utils/solana-address';

describe('MockSolanaProvider — full asset lifecycle', () => {
  const setup = async () => {
    const provider = new MockSolanaProvider();
    const { mintAddress } = await provider.createAssetMint({
      assetId: 1,
      name: 'Test Asset',
      symbol: 'TST',
      metadataUri: 'https://example.com/m.json',
      mintAuthority: 'mint-auth',
      freezeAuthority: 'freeze-auth',
      actorUserId: 1,
    });
    const a = await provider.ensureThawedAta({ mintAddress, ownerAddress: 'alice' });
    const b = await provider.ensureThawedAta({ mintAddress, ownerAddress: 'bob' });
    return { provider, mintAddress, alice: a.ataAddress, bob: b.ataAddress };
  };

  it('mock addresses can never be mistaken for chain addresses', async () => {
    const { mintAddress } = await setup();
    expect(isRealSolanaAddress(mintAddress)).toBe(false);
    expect(isRealSolanaAddress('GpWzhCJ5NqtSxMDexCjRECZng5XTszs8bCrvZmvg3T6H')).toBe(true);
  });

  it('ensureThawedAta is idempotent', async () => {
    const { provider, mintAddress, alice } = await setup();
    const again = await provider.ensureThawedAta({ mintAddress, ownerAddress: 'alice' });
    expect(again).toEqual({ ataAddress: alice, signature: null });
  });

  it('keeps supply == Σ balances through mint → transfer → burn', async () => {
    const { provider, mintAddress, alice, bob } = await setup();
    await provider.mintTo({ mintAddress, destinationAta: alice, amount: 1_000n });
    await provider.mintTo({ mintAddress, destinationAta: bob, amount: 400n });
    await provider.transferTokens({ mintAddress, sourceAta: alice, destinationAta: bob, sourceOwner: 'alice', amount: 250n });
    await provider.burnTokens({ mintAddress, sourceAta: bob, sourceOwner: 'bob', amount: 50n });

    const [supply, aBal, bBal] = await Promise.all([
      provider.getMintSupply(mintAddress),
      provider.getTokenBalance(alice),
      provider.getTokenBalance(bob),
    ]);
    expect([aBal, bBal]).toEqual([750n, 600n]);
    expect(supply).toBe(aBal + bBal);
  });

  it('refuses transfers out of a frozen account, and allows them after thaw', async () => {
    const { provider, mintAddress, alice, bob } = await setup();
    await provider.mintTo({ mintAddress, destinationAta: alice, amount: 10n });
    await provider.setAccountFrozen({ mintAddress, ataAddress: alice, frozen: true });
    await expect(
      provider.transferTokens({ mintAddress, sourceAta: alice, destinationAta: bob, sourceOwner: 'alice', amount: 1n }),
    ).rejects.toThrow(/frozen/);
    await provider.setAccountFrozen({ mintAddress, ataAddress: alice, frozen: false });
    await expect(
      provider.transferTokens({ mintAddress, sourceAta: alice, destinationAta: bob, sourceOwner: 'alice', amount: 1n }),
    ).resolves.toHaveProperty('signature');
  });

  it('refuses overdrafts', async () => {
    const { provider, mintAddress, alice, bob } = await setup();
    await provider.mintTo({ mintAddress, destinationAta: alice, amount: 5n });
    await expect(
      provider.transferTokens({ mintAddress, sourceAta: alice, destinationAta: bob, sourceOwner: 'alice', amount: 6n }),
    ).rejects.toThrow(/insufficient/);
  });

  it('rent recovery: accounts and mint only close at zero, and then report null', async () => {
    const { provider, mintAddress, alice, bob } = await setup();
    const destination = 'fee-payer';
    await provider.mintTo({ mintAddress, destinationAta: alice, amount: 3n });

    expect(await provider.getAccountLamports(alice)).toBe(MOCK_ATA_RENT_LAMPORTS);
    expect(await provider.getAccountLamports(mintAddress)).toBe(MOCK_MINT_RENT_LAMPORTS);

    await expect(
      provider.closeTokenAccounts({ mintAddress, accounts: [{ ataAddress: alice, ownerAddress: 'alice' }], destination }),
    ).rejects.toThrow(/not zero/);
    await expect(provider.closeMint({ mintAddress, destination })).rejects.toThrow(/supply > 0/);

    await provider.burnTokens({ mintAddress, sourceAta: alice, sourceOwner: 'alice', amount: 3n });
    await provider.closeTokenAccounts({
      mintAddress,
      accounts: [
        { ataAddress: alice, ownerAddress: 'alice' },
        { ataAddress: bob, ownerAddress: 'bob' },
      ],
      destination,
    });
    await provider.closeMint({ mintAddress, destination });

    expect(await provider.getAccountLamports(alice)).toBeNull();
    expect(await provider.getAccountLamports(bob)).toBeNull();
    expect(await provider.getAccountLamports(mintAddress)).toBeNull();
  });
});
