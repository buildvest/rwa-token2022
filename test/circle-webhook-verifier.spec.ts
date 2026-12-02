import { generateKeyPairSync, sign } from 'crypto';
import { CircleWebhookVerifier } from '../src/circle/circle-webhook-verifier';

describe('CircleWebhookVerifier', () => {
  // Real P-256 keypair — genuine ECDSA verification, not a mock.
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubDerB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const body = Buffer.from(JSON.stringify({ notificationId: 'n1', notificationType: 'transactions.inbound' }));
  const get = jest.fn();
  const verifier = () => new CircleWebhookVerifier({ get, post: jest.fn() });

  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ data: { publicKey: pubDerB64 } });
  });

  it('verifies DER and IEEE-P1363 encoded signatures', async () => {
    const der = sign('sha256', body, privateKey).toString('base64');
    const p1363 = sign('sha256', body, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    await expect(verifier().verifySignature(body, der, 'k1')).resolves.toBe(true);
    await expect(verifier().verifySignature(body, p1363, 'k1')).resolves.toBe(true);
  });

  it('rejects a tampered body, missing headers, or an unknown key', async () => {
    const sig = sign('sha256', body, privateKey).toString('base64');
    const v = verifier();
    await expect(v.verifySignature(Buffer.from('tampered'), sig, 'k1')).resolves.toBe(false);
    await expect(v.verifySignature(body, '', 'k1')).resolves.toBe(false);
    await expect(v.verifySignature(body, sig, '')).resolves.toBe(false);
    get.mockResolvedValueOnce({ data: {} });
    await expect(v.verifySignature(body, sig, 'missing')).resolves.toBe(false);
  });

  it('caches the public key per key id', async () => {
    const sig = sign('sha256', body, privateKey).toString('base64');
    const v = verifier();
    await v.verifySignature(body, sig, 'k1');
    await v.verifySignature(body, sig, 'k1');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/v2/notifications/publicKey/k1');
  });
});
