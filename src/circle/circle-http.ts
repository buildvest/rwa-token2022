/**
 * Minimal JSON client for the Circle API (Node 20+ `fetch`). The production
 * services use axios inside NestJS; this keeps the extract dependency-free and
 * lets tests inject a fake.
 */
export interface CircleHttp {
  get(path: string): Promise<any>;
  post(path: string, body: unknown): Promise<any>;
}

export class CircleHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`Circle API ${status}: ${JSON.stringify(body)}`);
    this.name = 'CircleHttpError';
  }
}

export function createCircleHttp(opts: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}): CircleHttp {
  const baseUrl = (opts.baseUrl ?? 'https://api.circle.com').replace(/\/$/, '');
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new CircleHttpError(res.status, json);
    return json;
  };
  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
  };
}
