/** Same shape as JobPageProbe in the applications domain (plugins do not import domain contracts). */
export type PageProbe = Readonly<{ check(url: string, signal?: AbortSignal): Promise<'gone' | 'unknown'> }>;

export type JobPageProbeOptions = Readonly<{
  timeoutMs: number;
  /** Least time between two requests: LinkedIn answers 429 to a quick series. */
  minIntervalMs: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;

// A plain browser User-Agent: job boards answer bot agents with 403/999, which would hide a real 404.
const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/**
 * GET of the job page without cookies, redirects followed. Only 404 and 410 mean the vacancy is gone
 * (checked live: closed LinkedIn and Booking.com jobs answer 404, open ones 200). Everything else — 2xx,
 * 403, 429, 5xx, a timeout — is `unknown`, so a busy or bot-shy site never deletes a live vacancy.
 */
export function createJobPageProbe(options: JobPageProbeOptions): PageProbe {
  const fetchPage = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last = -Infinity;

  return {
    async check(url, signal) {
      const wait = last + options.minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
      try {
        const timeout = AbortSignal.timeout(options.timeoutMs);
        const response = await fetchPage(url, {
          method: 'GET', redirect: 'follow', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml', 'accept-language': 'en' },
        });
        await response.body?.cancel();
        return response.status === 404 || response.status === 410 ? 'gone' : 'unknown';
      } catch {
        return 'unknown';
      }
    },
  };
}
