import type { BrowserContext, Page, Route } from '@playwright/test';
import type { FaultBus } from './faultBus';
import type {
  FaultTransport,
  RequestSnapshot,
  SyntheticResponse,
  UpstreamResponseHandle,
} from './types';

export interface PlaywrightFaultAdapterOptions {
  /** Playwright route pattern passed to `target.route(urlPattern, handler)`. Defaults to matching all URLs. */
  urlPattern?: string | RegExp | ((url: URL) => boolean);
  /** Automatically answer OPTIONS CORS preflights with 200. Default `false`. */
  handleCorsPreflight?: boolean;
  /** Add permissive CORS headers to synthetic responses. Default `false`. */
  defaultCorsHeaders?: boolean;
  /** Upstream fetch timeout in ms for post-commit holds/losses. Default `30_000`. */
  upstreamTimeoutMs?: number;
  /**
   * Fallback URL used if a minimal unit-test Route mock omits `route.request()`.
   * In real Playwright runs `route.request().url()` is always present.
   */
  fallbackUrl?: string;
}

export interface PlaywrightFaultAttachment {
  readonly handler: (route: Route) => Promise<void>;
  detach(): Promise<void>;
  dispose(): Promise<void>;
}

const DEFAULT_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

function readRequestSnapshot(route: Route, fallbackUrl: string): RequestSnapshot {
  const req = typeof route.request === 'function' ? route.request() : undefined;
  if (!req) {
    return {
      url: fallbackUrl,
      method: 'GET',
    };
  }

  const url = typeof req.url === 'function' ? req.url() : fallbackUrl;
  const method = typeof req.method === 'function' ? req.method() : 'GET';
  const headers = typeof req.headers === 'function' ? req.headers() : undefined;
  const rawBody = typeof req.postData === 'function' ? req.postData() : null;

  let body: unknown;
  if (typeof req.postDataJSON === 'function') {
    try {
      body = req.postDataJSON();
    } catch {
      body = undefined;
    }
  }

  return {
    url,
    method,
    headers,
    body,
    rawBody,
  };
}

function serializeFulfillBody(
  body: SyntheticResponse['body'],
): string | Buffer | undefined {
  if (body === undefined) return undefined;
  if (typeof body === 'string' || Buffer.isBuffer(body)) return body;
  return JSON.stringify(body);
}

/**
 * Attaches a transport-agnostic `FaultBus` to a Playwright `Page` or `BrowserContext`.
 *
 * Uses `route.fallback()` on non-matching requests so fault injection cleanly composes
 * in front of explicit browser route mocks without swallowing them.
 */
export async function attachFaultBus(
  target: Page | BrowserContext,
  bus: FaultBus,
  options: PlaywrightFaultAdapterOptions = {},
): Promise<PlaywrightFaultAttachment> {
  const urlPattern = options.urlPattern ?? '**/*';
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;
  const fallbackUrl =
    options.fallbackUrl ?? (typeof urlPattern === 'string' ? urlPattern : 'http://localhost/');

  const handler = async (route: Route): Promise<void> => {
    const request = readRequestSnapshot(route, fallbackUrl);

    if (options.handleCorsPreflight && request.method.toUpperCase() === 'OPTIONS') {
      try {
        await route.fulfill({
          status: 200,
          headers: DEFAULT_CORS_HEADERS,
        });
      } catch {
        // Ignore if page/context closed mid-flight.
      }
      return;
    }

    const transport: FaultTransport = {
      async fallback() {
        try {
          if (typeof route.fallback === 'function') {
            await route.fallback();
          } else if (typeof route.continue === 'function') {
            await route.continue();
          }
        } catch {
          // Ignore if already handled or closed.
        }
      },
      async continue() {
        try {
          if (typeof route.continue === 'function') {
            await route.continue();
          } else if (typeof route.fallback === 'function') {
            await route.fallback();
          }
        } catch {
          // Ignore if already handled or closed.
        }
      },
      async abort(errorCode = 'failed') {
        try {
          await route.abort(errorCode);
        } catch {
          // Ignore if already handled or closed.
        }
      },
      async fulfill(response: SyntheticResponse) {
        const headers = options.defaultCorsHeaders
          ? { ...DEFAULT_CORS_HEADERS, ...(response.headers ?? {}) }
          : response.headers;
        await route.fulfill({
          status: response.status ?? 200,
          contentType: response.contentType,
          body: serializeFulfillBody(response.body),
          ...(headers ? { headers } : {}),
        });
      },
      fetchUpstream(inspect): Promise<UpstreamResponseHandle> {
        return route
          .fetch({
            maxRetries: 0,
            timeout: upstreamTimeoutMs,
          })
          .then((response) => {
            const status = response.status();
            const ok =
              typeof response.ok === 'function' ? response.ok() : status >= 200 && status < 300;
            const headers =
              typeof response.headers === 'function' ? response.headers() : undefined;
            let disposed = false;

            const handle: UpstreamResponseHandle = {
              snapshot: {
                status,
                ok,
                headers,
                contentType: headers?.['content-type'],
                json: () => response.json(),
                text: () => response.text(),
              },
              async deliver() {
                await route.fulfill({ response });
              },
              async dispose() {
                if (disposed) return;
                disposed = true;
                if (typeof response.dispose === 'function') {
                  await response.dispose();
                }
              },
            };

            if (!inspect) return handle;
            try {
              const inspected = inspect(handle.snapshot);
              if (inspected && typeof (inspected as Promise<void>).then === 'function') {
                return (inspected as Promise<void>).then(
                  () => handle,
                  async (err) => {
                    await handle.dispose().catch(() => undefined);
                    throw err;
                  },
                );
              }
              return handle;
            } catch (err) {
              return handle
                .dispose()
                .catch(() => undefined)
                .then(() => {
                  throw err;
                });
            }
          });
      },
    };

    await bus.handle(request, transport);
  };

  await target.route(urlPattern, handler);

  let detached = false;
  const detach = async (): Promise<void> => {
    if (detached) return;
    detached = true;
    if (typeof target.unroute === 'function') {
      await target.unroute(urlPattern, handler);
    }
  };

  return {
    handler,
    detach,
    async dispose(): Promise<void> {
      await bus.dispose();
      await detach();
    },
  };
}
