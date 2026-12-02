/*
 * REFERENCE EXTRACT — BuildVest private codebase (buildvest-backend: src/common/services).
 * Shown for review only; NOT compiled in this repository. It depends on
 * NestJS configuration and wallet-module wiring that are not published here.
 * The runnable, tested equivalent lives in src/circle/. T-/P-numbers and §
 * references in comments point to the internal design docs.
 * Copyright (c) Vest Thesis Inc. / BuildVest. All rights reserved.
 */

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { createPublicKey, verify, KeyObject, DSAEncoding } from 'crypto';

/**
 * Circle webhook signature verification (T4.2 / P1.7). Circle signs each v2
 * notification with an asymmetric key (**ECDSA P-256 / SHA-256**) — NOT the HMAC
 * scheme the other providers use. Each delivery carries:
 *   - `X-Circle-Signature`  base64 DER ECDSA signature over the raw JSON body
 *   - `X-Circle-Key-Id`     UUID of the key that signed it
 *
 * Verify by fetching the public key (`GET /v2/notifications/publicKey/{keyId}`,
 * Bearer API key), then checking the signature against the raw body. Public keys
 * are immutable per id, so we cache them.
 *
 * Docs: https://developers.circle.com/wallets/webhook-notifications
 */
@Injectable()
export class CircleWebhookService {
  private readonly logger = new Logger(CircleWebhookService.name);
  private readonly http: AxiosInstance;
  private readonly apiKey: string;
  private readonly keyCache = new Map<string, KeyObject>();

  constructor(private readonly config: ConfigService) {
    const baseURL =
      this.config.get<string>('app.providers.circleBaseUrl') ??
      'https://api.circle.com';
    this.apiKey = this.config.get<string>('app.providers.circleApiKey') ?? '';
    this.http = axios.create({
      baseURL,
      headers: { Authorization: `Bearer ${this.apiKey}` },
      timeout: 15000,
    });
  }

  /** True when the API key needed to fetch signing keys is present. */
  get isConfigured(): boolean {
    return !!this.apiKey;
  }

  /**
   * Verify a Circle webhook signature over the raw request body. Returns false on
   * any failure (missing key id, key fetch error, bad signature) — the caller
   * (WebhookSignatureGuard) rejects the request. Never throws.
   */
  async verifySignature(
    rawBody: Buffer,
    signatureB64: string,
    keyId: string,
  ): Promise<boolean> {
    if (!signatureB64 || !keyId) return false;
    try {
      const publicKey = await this.getPublicKey(keyId);
      if (!publicKey) return false;
      const signature = Buffer.from(signatureB64, 'base64');
      // ECDSA signatures come in two encodings — ASN.1 DER (default) and raw
      // r‖s (IEEE-P1363). Circle uses DER, but accept both so a signer-side
      // encoding choice can't silently reject valid webhooks.
      const encodings: DSAEncoding[] = ['der', 'ieee-p1363'];
      for (const dsaEncoding of encodings) {
        try {
          if (
            verify(
              'sha256',
              rawBody,
              { key: publicKey, dsaEncoding },
              signature,
            )
          ) {
            return true;
          }
        } catch {
          // malformed for this encoding — try the next
        }
      }
      return false;
    } catch (error) {
      this.logger.warn(
        `Circle signature verification failed: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  /** Fetch + cache the public key for a key id. Circle returns it base64 (DER SPKI). */
  private async getPublicKey(keyId: string): Promise<KeyObject | null> {
    const cached = this.keyCache.get(keyId);
    if (cached) return cached;

    const { data } = await this.http.get(
      `/v2/notifications/publicKey/${encodeURIComponent(keyId)}`,
    );
    const raw: string | undefined = data?.data?.publicKey;
    if (!raw) {
      this.logger.warn(`Circle public key ${keyId} not found in response`);
      return null;
    }
    // Accept either a PEM block or bare base64-encoded DER (SubjectPublicKeyInfo).
    const publicKey = raw.includes('BEGIN')
      ? createPublicKey(raw)
      : createPublicKey({
          key: Buffer.from(raw, 'base64'),
          format: 'der',
          type: 'spki',
        });
    this.keyCache.set(keyId, publicKey);
    return publicKey;
  }
}
