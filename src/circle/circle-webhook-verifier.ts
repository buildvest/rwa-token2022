import { createPublicKey, DSAEncoding, KeyObject, verify } from 'crypto';
import { Logger, silentLogger } from '../errors';
import { CircleHttp } from './circle-http';

/**
 * Circle webhook signature verification — framework-free port of BuildVest's
 * production `CircleWebhookService`. Circle signs each v2 notification with an
 * asymmetric key (ECDSA P-256 / SHA-256), not an HMAC:
 *
 *   X-Circle-Signature  base64 ECDSA signature over the raw JSON body
 *   X-Circle-Key-Id     id of the signing key
 *
 * The public key is fetched from `GET /v2/notifications/publicKey/{keyId}` and
 * cached (keys are immutable per id). Never throws: any failure returns false
 * and the endpoint rejects the request.
 *
 * Docs: https://developers.circle.com/wallets/webhook-notifications
 */
export class CircleWebhookVerifier {
  private readonly keyCache = new Map<string, KeyObject>();

  constructor(
    private readonly http: CircleHttp,
    private readonly logger: Logger = silentLogger,
  ) {}

  async verifySignature(rawBody: Buffer, signatureB64: string, keyId: string): Promise<boolean> {
    if (!signatureB64 || !keyId) return false;
    try {
      const publicKey = await this.getPublicKey(keyId);
      if (!publicKey) return false;
      const signature = Buffer.from(signatureB64, 'base64');
      // Circle uses DER; accept raw r‖s (IEEE-P1363) too so a signer-side
      // encoding choice can't silently reject valid webhooks.
      const encodings: DSAEncoding[] = ['der', 'ieee-p1363'];
      for (const dsaEncoding of encodings) {
        try {
          if (verify('sha256', rawBody, { key: publicKey, dsaEncoding }, signature)) return true;
        } catch {
          // malformed for this encoding — try the next
        }
      }
      return false;
    } catch (error) {
      this.logger.warn(`Circle signature verification failed: ${(error as Error)?.message}`);
      return false;
    }
  }

  private async getPublicKey(keyId: string): Promise<KeyObject | null> {
    const cached = this.keyCache.get(keyId);
    if (cached) return cached;
    const body = await this.http.get(`/v2/notifications/publicKey/${encodeURIComponent(keyId)}`);
    const raw: string | undefined = body?.data?.publicKey;
    if (!raw) {
      this.logger.warn(`Circle public key ${keyId} not found in response`);
      return null;
    }
    // PEM block or bare base64 DER (SubjectPublicKeyInfo).
    const publicKey = raw.includes('BEGIN')
      ? createPublicKey(raw)
      : createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' });
    this.keyCache.set(keyId, publicKey);
    return publicKey;
  }
}
