/**
 * Thrown when a write is attempted without the signers it needs, or with
 * signers that do not match the declared owners. The platform maps this to
 * HTTP 503; here it is a plain error.
 */
export class SolanaProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SolanaProviderError';
  }
}

export interface Logger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const consoleLogger = (scope: string): Logger => ({
  log: (m) => console.log(`[${scope}] ${m}`),
  warn: (m) => console.warn(`[${scope}] ${m}`),
  error: (m) => console.error(`[${scope}] ${m}`),
});

export const silentLogger: Logger = {
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
