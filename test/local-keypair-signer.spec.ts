import { LocalKeypairSigner } from '../src/signing/local-keypair-signer';
import { SolanaKeyPurpose } from '../src/signing/signing-port';

describe('LocalKeypairSigner', () => {
  it('provisions one key per (purpose, scope), idempotently', async () => {
    const signer = new LocalKeypairSigner();
    const a1 = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 1 });
    const a2 = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 1 });
    const b = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 2 });
    const mint5 = await signer.ensureKey(SolanaKeyPurpose.MINT_AUTHORITY, { assetId: 5 });
    const freeze5 = await signer.ensureKey(SolanaKeyPurpose.FREEZE_AUTHORITY, { assetId: 5 });

    expect(a2).toEqual(a1);
    expect(new Set([a1.publicKey, b.publicKey, mint5.publicKey, freeze5.publicKey]).size).toBe(4);
  });

  it('enforces key scoping', () => {
    const signer = new LocalKeypairSigner();
    expect(() => signer.ensureKey(SolanaKeyPurpose.INVESTOR)).toThrow(/userId/);
    expect(() => signer.ensureKey(SolanaKeyPurpose.MINT_AUTHORITY)).toThrow(/assetId/);
  });

  it('lends keypairs to a closure and logs authority sessions', async () => {
    const signer = new LocalKeypairSigner();
    const investor = await signer.ensureKey(SolanaKeyPurpose.INVESTOR, { userId: 9 });
    const pk = await signer.withKeypair(investor.id, async (kp) => kp.publicKey.toBase58());
    expect(pk).toBe(investor.publicKey);
    await expect(signer.withKeypair(999, async () => 0)).rejects.toThrow(/Unknown key/);

    const mintAuth = await signer.ensureKey(SolanaKeyPurpose.MINT_AUTHORITY, { assetId: 3 });
    const sessionPk = await signer.withAuthoritySession(
      { assetId: 3, purposes: [SolanaKeyPurpose.MINT_AUTHORITY], actorUserId: 1, reason: 'TGE' },
      async (auth) => auth.get(SolanaKeyPurpose.MINT_AUTHORITY)!.publicKey.toBase58(),
    );
    expect(sessionPk).toBe(mintAuth.publicKey);
    expect(signer.sessionLog.map((s) => s.reason)).toEqual(['TGE']);
  });
});
