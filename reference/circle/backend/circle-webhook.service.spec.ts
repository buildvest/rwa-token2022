/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/common/services).
 * Shown for review only; NOT compiled in this repository.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

import { generateKeyPairSync, sign } from 'crypto';
import axios from 'axios';
import { CircleWebhookService } from './circle-webhook.service';

jest.mock('axios');

describe('CircleWebhookService', () => {
  // Real P-256 keypair — the tests exercise genuine ECDSA verification, not a mock.
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const pubDerB64 = publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
  const body = Buffer.from(
    JSON.stringify({
      notificationId: 'n1',
      notificationType: 'transactions.inbound',
    }),
  );

  const mockGet = jest.fn();

  const makeService = (apiKey: string | undefined = 'TEST_API_KEY:x') => {
    (axios.create as jest.Mock).mockReturnValue({ get: mockGet });
    const config = {
      get: (k: string) =>
        ({
          'app.providers.circleApiKey': apiKey,
          'app.providers.circleBaseUrl': 'https://api.circle.com',
        })[k],
    } as any;
    return new CircleWebhookService(config);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGet.mockResolvedValue({ data: { data: { publicKey: pubDerB64 } } });
  });

  it('verifies a valid DER-encoded ECDSA signature', async () => {
    const svc = makeService();
    const sig = sign('sha256', body, privateKey).toString('base64');
    await expect(svc.verifySignature(body, sig, 'key-1')).resolves.toBe(true);
  });

  it('verifies a valid IEEE-P1363-encoded signature (encoding fallback)', async () => {
    const svc = makeService();
    const sig = sign('sha256', body, {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');
    await expect(svc.verifySignature(body, sig, 'key-1')).resolves.toBe(true);
  });

  it('rejects a signature over a tampered body', async () => {
    const svc = makeService();
    const sig = sign('sha256', body, privateKey).toString('base64');
    await expect(
      svc.verifySignature(Buffer.from('tampered'), sig, 'key-1'),
    ).resolves.toBe(false);
  });

  it('rejects a missing signature or key id', async () => {
    const svc = makeService();
    await expect(svc.verifySignature(body, '', 'key-1')).resolves.toBe(false);
    await expect(svc.verifySignature(body, 'sig', '')).resolves.toBe(false);
  });

  it('returns false when the public key cannot be fetched', async () => {
    const svc = makeService();
    mockGet.mockResolvedValueOnce({ data: { data: {} } });
    const sig = sign('sha256', body, privateKey).toString('base64');
    await expect(svc.verifySignature(body, sig, 'missing')).resolves.toBe(
      false,
    );
  });

  it('caches the public key (one fetch across repeated calls)', async () => {
    const svc = makeService();
    const sig = sign('sha256', body, privateKey).toString('base64');
    await svc.verifySignature(body, sig, 'key-1');
    await svc.verifySignature(body, sig, 'key-1');
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});
