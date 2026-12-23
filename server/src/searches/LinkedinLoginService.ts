import type { Clock } from '../../framework/core/runtime.js';
import { linkedinFeedUrl, linkedinLoginStatus } from './LinkedinLoginRules.js';
import { BrowserUnavailableError } from './SearchTypes.js';
import type { Browser, LinkedinLogin, LinkedinLoginApi, LinkedinLoginCheck } from './SearchTypes.js';

/** /feed renders (or goes to the login page) a few seconds after it opened, so an unclear page is read again. */
const reads = 4;
const readWaitMs = 2_000;
/** The whole check; the broker alone would wait two minutes per call. */
const checkTimeoutMs = 60_000;

/**
 * Opens LinkedIn's feed in the shared tab and tells whether the session is alive. One object per process:
 * applying, collecting and the bot check through it, and `latest()` is the last known answer for all of them.
 * The caller of `check` holds the browser lock.
 */
export class LinkedinLoginService implements LinkedinLoginApi {
  private last: LinkedinLogin = { status: 'unknown', checkedAt: null };
  private readonly listeners: ((result: LinkedinLoginCheck) => void)[] = [];

  constructor(
    private readonly browser: Pick<Browser, 'open' | 'currentPage' | 'text' | 'links'>,
    private readonly clock: Clock,
    private readonly pause: (ms: number, signal: AbortSignal) => Promise<void>,
  ) {}

  latest(): LinkedinLogin {
    return this.last;
  }

  subscribe(listener: (result: LinkedinLoginCheck) => void): void {
    this.listeners.push(listener);
  }

  async check(signal?: AbortSignal): Promise<LinkedinLoginCheck> {
    const deadline = AbortSignal.timeout(checkTimeoutMs);
    const found = await this.look(signal ? AbortSignal.any([signal, deadline]) : deadline);
    const result: LinkedinLoginCheck = { ...found, checkedAt: this.clock.now().toISOString() };
    // A stopped check saw nothing: the last known answer stays.
    if (signal?.aborted) return { ...result, status: 'unknown', detail: 'проверка остановлена' };
    this.last = { status: result.status, checkedAt: result.checkedAt };
    for (const listener of this.listeners) listener(result);
    return result;
  }

  private async look(signal: AbortSignal): Promise<Pick<LinkedinLoginCheck, 'status' | 'detail'>> {
    let detail = '';
    try {
      const opened = await this.browser.open(linkedinFeedUrl, signal);
      const first = linkedinLoginStatus({ ...opened, httpStatus: opened.status });
      if (first !== 'unknown') return { status: first, detail: opened.url };
      for (let read = 0; read < reads; read++) {
        if (read) await this.pause(readWaitMs, signal);
        try {
          const page = await this.browser.currentPage(signal);
          if (!page) { detail = 'вкладка пуста'; continue; }
          detail = `непонятная страница: ${page.title || page.url}`;
          const { text } = await this.browser.text(signal);
          const { links } = await this.browser.links(signal);
          const status = linkedinLoginStatus({ ...page, httpStatus: opened.status, text, links });
          if (status !== 'unknown') return { status, detail: page.url };
        } catch (error) {
          // The page may go to the login page while it is read; an unreachable browser will not come back.
          if (signal.aborted || error instanceof BrowserUnavailableError) throw error;
          detail = error instanceof Error ? error.message : String(error);
        }
      }
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    return { status: 'unknown', detail };
  }
}
