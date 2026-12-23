import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { BrowserBusyError } from '../plugins/browser-lock.js';
import { linkedinAlertStore } from '../plugins/linkedin-alert-store.js';
import type { InlineKeyboard } from '../plugins/telegram.js';
import { checkEveryMs, checkRetryMs, linkedinStatusLine, LinkedinWatch, requeueResultText } from '../scripts/bot-linkedin.js';
import type { LinkedinWatchDeps } from '../scripts/bot-linkedin.js';
import { heldLinkedinLine, onLinkedin, saysLinkedinSignedOut } from '../src/applications/ApplicationRules.js';
import type { LoginRequeueLine } from '../src/applications/ApplicationTypes.js';
import { linkedinFeedUrl, linkedinLoginStatus } from '../src/searches/LinkedinLoginRules.js';
import { LinkedinLoginService } from '../src/searches/LinkedinLoginService.js';
import { BrowserError, BrowserUnavailableError } from '../src/searches/SearchTypes.js';
import type { Browser, LinkedinLoginCheck, LinkedinLoginStatus } from '../src/searches/SearchTypes.js';

const loginText = 'Sign in\n\nEmail or phone\n\nPassword\n\nForgot password?\n\nSign in';
const feedText = 'Start a post\n\nVideo\nPhoto\n\nSort by: Top';
const profileLink = { href: 'https://www.linkedin.com/in/someone-1/', text: 'Someone' };

describe('LinkedIn login rules', () => {
  const page = (url: string, extra: Partial<Parameters<typeof linkedinLoginStatus>[0]> = {}) => linkedinLoginStatus({ url, title: 'LinkedIn', ...extra });

  it('login, authwall, uas, checkpoint and signup pages are signed out', () => {
    for (const url of [
      'https://www.linkedin.com/login?session_redirect=https%3A%2F%2Fwww.linkedin.com%2Ffeed%2F', 'https://www.linkedin.com/uas/login?x=1',
      'https://www.linkedin.com/authwall?trk=x', 'https://ie.linkedin.com/checkpoint/challenge/1', 'https://www.linkedin.com/signup/cold-join',
    ]) expect(page(url)).toBe('signed_out');
  });

  it('/feed that shows the login form or the guest title is signed out, whatever the address says', () => {
    expect(page(linkedinFeedUrl, { text: loginText, links: [] })).toBe('signed_out');
    expect(page(linkedinFeedUrl, { title: 'LinkedIn Login, Sign in | LinkedIn' })).toBe('signed_out');
    expect(page('https://www.linkedin.com/', { title: 'LinkedIn: Log In or Sign Up' })).toBe('signed_out');
  });

  it('a feed is told by its own content', () => {
    expect(page(linkedinFeedUrl, { title: '(3) Feed | LinkedIn', text: feedText })).toBe('ok');
    expect(page(linkedinFeedUrl, { title: 'Feed | LinkedIn', text: 'Лента', links: [profileLink] })).toBe('ok');
    // A post that talks about signing in is not a login form.
    expect(page(linkedinFeedUrl, { text: `${feedText}\nJoin now\nEmail`, links: [profileLink] })).toBe('ok');
  });

  it('anything else is unknown, never signed out', () => {
    expect(page(linkedinFeedUrl)).toBe('unknown');
    expect(page(linkedinFeedUrl, { text: 'Something went wrong' })).toBe('unknown');
    expect(page(linkedinFeedUrl, { httpStatus: 429, text: loginText })).toBe('unknown');
    expect(page('https://www.linkedin.com/jobs/', { links: [profileLink] })).toBe('unknown');
    expect(page('https://evil.example/login')).toBe('unknown');
    expect(page('chrome-error://chromewebdata/')).toBe('unknown');
    expect(page('about:blank')).toBe('unknown');
  });
});

type FakePage = { url: string; title?: string; text?: string; links?: { href: string; text: string }[] } | Error;
/** The first page answers `open`, each next read takes the next one (the last one stays). */
function fakeBrowser(pages: FakePage[]) {
  const calls: string[] = [];
  let index = 0;
  const now = () => {
    const page = pages[Math.min(index, pages.length - 1)]!;
    if (page instanceof Error) throw page;
    return { title: 'LinkedIn', text: '', links: [], ...page };
  };
  const browser: Pick<Browser, 'open' | 'currentPage' | 'text' | 'links'> = {
    async open(url) { calls.push(`open ${url}`); const { url: at, title } = now(); index++; return { url: at, title, status: 200 }; },
    async currentPage() { calls.push('read'); try { const { url, title } = now(); return { url, title }; } catch (error) { index++; throw error; } },
    async text() { const { url, text } = now(); return { url, text }; },
    async links() { const { url, links } = now(); index++; return { url, links }; },
  };
  return { browser, calls };
}

describe('LinkedinLoginService', () => {
  const at = new Date('2026-12-20T10:00:00Z');
  const service = (pages: FakePage[]) => {
    const fake = fakeBrowser(pages);
    return { ...fake, login: new LinkedinLoginService(fake.browser, { now: () => at }, async () => {}) };
  };

  it('latest() is unknown before the first check and keeps the last result after it', async () => {
    const { login, calls } = service([{ url: 'https://www.linkedin.com/login?session_redirect=x' }]);
    expect(login.latest()).toEqual({ status: 'unknown', checkedAt: null });
    const heard: LinkedinLoginCheck[] = [];
    login.subscribe((result) => heard.push(result));
    expect(await login.check()).toMatchObject({ status: 'signed_out', checkedAt: at.toISOString() });
    expect(login.latest()).toEqual({ status: 'signed_out', checkedAt: at.toISOString() });
    expect(heard).toHaveLength(1);
    // The address was enough: the page itself is not read.
    expect(calls).toEqual([`open ${linkedinFeedUrl}`]);
  });

  it('waits for the feed to render, and for a late move to the login page', async () => {
    const feed = service([{ url: linkedinFeedUrl }, { url: linkedinFeedUrl }, { url: linkedinFeedUrl, text: feedText }]);
    expect((await feed.login.check()).status).toBe('ok');
    const late = service([{ url: linkedinFeedUrl }, new BrowserError('page changed while reading text'), { url: 'https://www.linkedin.com/login' }]);
    expect((await late.login.check()).status).toBe('signed_out');
  });

  it('a missing broker, an error and a strange page are unknown', async () => {
    const down = service([new BrowserUnavailableError('browser broker is not running')]);
    expect(await down.login.check()).toMatchObject({ status: 'unknown', detail: 'browser broker is not running' });
    const strange = service([{ url: linkedinFeedUrl, title: 'Oops' }]);
    expect(await strange.login.check()).toMatchObject({ status: 'unknown', detail: 'непонятная страница: Oops' });
    expect(strange.calls.filter((call) => call === 'read')).toHaveLength(4);
  });

  it('a stopped check leaves the last answer and tells nobody', async () => {
    const { login } = service([{ url: linkedinFeedUrl, text: feedText }]);
    await login.check();
    let heard = 0;
    login.subscribe(() => { heard++; });
    expect((await login.check(AbortSignal.abort())).status).toBe('unknown');
    expect(login.latest().status).toBe('ok');
    expect(heard).toBe(0);
  });
});

describe('notes about a missing LinkedIn login', () => {
  it('matches the ways the agent says it', () => {
    for (const note of [
      'подать вручную: браузер не авторизован в LinkedIn: страница вакансии открылась в гостевом режиме',
      'Не удалось: сессия LinkedIn в браузере не авторизована.',
      'На странице вакансии LinkedIn браузер не авторизован. Нужен вход.',
      'Страница открывается в гостевом (неавторизованном) режиме: в шапке «Join now» / «Sign in».',
      'Страница вакансии LinkedIn открылась в гостевом режиме',
      'В браузере нет входа в LinkedIn.',
      'В браузере нет активной сессии LinkedIn: форма недоступна',
      'в браузере активной сессии LinkedIn нет, а входить с паролем запрещено',
      'Агент не вошёл в аккаунт LinkedIn',
    ]) expect(saysLinkedinSignedOut(note), note).toBe(true);
  });

  it('leaves other reasons alone', () => {
    for (const note of [
      null, '', 'Workday: нужен аккаунт', 'Капча на странице LinkedIn',
      'Вакансия LinkedIn ведёт на Workday. Браузер не авторизован в Workday, без входа форма недоступна.',
      'LinkedIn ведёт на сайт компании, где браузер не авторизован',
      'Форма ATS открыта в гостевом режиме, но просит капчу',
      'Страница LinkedIn открыта не в гостевом режиме, вход есть; Easy Apply просит подтвердить телефон',
      'Вход в LinkedIn есть, но кнопки Easy Apply нет',
      'без входа на сайт работодателя форма недоступна',
    ]) expect(saysLinkedinSignedOut(note), String(note)).toBe(false);
  });

  it('tells LinkedIn pages and words the held line', () => {
    expect(onLinkedin('https://ie.linkedin.com/jobs/view/1')).toBe(true);
    expect(onLinkedin('https://notlinkedin.com/jobs')).toBe(false);
    expect(onLinkedin('x')).toBe(false);
    expect(heldLinkedinLine({ count: 3, login: 'signed_out', detail: '' }))
      .toBe('LinkedIn: отложено вакансий — 3, остались в To Apply: в браузере агента нет входа в LinkedIn (войти — /login в боте).');
    const unknown = heldLinkedinLine({ count: 1, login: 'unknown', detail: 'нет брокера' });
    expect(unknown).toContain('проверить не удалось (нет брокера)');
    expect(unknown).not.toContain('нет входа');
  });
});

describe('LinkedinWatch', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'linkedin-alert-'));
  const file = path.join(directory, 'state.json');
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  let now: Date;
  let status: LinkedinLoginStatus;
  let sent: { text: string; keyboard?: InlineKeyboard }[];
  let sendFails: boolean;
  let busy: string | null;
  let browserBusy: boolean;
  let nextRunAt: Date | null;
  let events: string[];
  let lost: LoginRequeueLine[];
  let work: Promise<void>[];
  let pending: { callback: () => void; ms: number } | null;
  let listeners: ((result: LinkedinLoginCheck) => void)[];

  const line = (outcome: LoginRequeueLine['outcome'], message: string | null = null): LoginRequeueLine =>
    ({ jobId: 'j1', title: 'Node <Dev>', company: 'Acme', outcome, note: 'n', message });
  const result = (): LinkedinLoginCheck => ({ status, checkedAt: now.toISOString(), detail: 'd' });
  const later = (hours: number) => { now = new Date(now.getTime() + hours * 3_600_000); };
  const settled = async () => { while (work.length) await work.shift(); };
  /** What applying or collecting does: a check through the shared object, not through the watch. */
  const checkedByTask = async () => { for (const listener of listeners) listener(result()); await settled(); };
  const watch = (): LinkedinWatch => {
    listeners = [];
    const deps: LinkedinWatchDeps = {
      login: {
        check: async () => { events.push('check'); const found = result(); for (const listener of listeners) listener(found); return found; },
        latest: () => result(), subscribe: (listener) => { listeners.push(listener); },
      },
      store: linkedinAlertStore(file),
      runner: { busyText: () => busy, exclusive: async (_label, action) => (busy ? null : { result: await action(new AbortController().signal) }) },
      lockBrowser: (task) => {
        if (browserBusy) throw new BrowserBusyError({ task: 'collect', pid: 1, startedAt: now.toISOString() });
        events.push(`lock ${task}`);
        return { holder: { task, pid: 1, startedAt: '' }, release: () => { events.push('release'); } };
      },
      requeue: async (dryRun) => { events.push(`requeue ${dryRun}`); return lost; },
      nextRunAt: () => nextRunAt,
      send: async (message) => { if (sendFails) throw new Error('Telegram down'); sent.push(message); },
      track: (job) => { work.push(job); },
      now: () => now,
      timer: { set: (callback, ms) => (pending = { callback, ms }), clear: () => { pending = null; } },
      out: { line: () => {}, warn: () => {} },
    };
    return new LinkedinWatch(deps);
  };

  beforeEach(() => {
    rmSync(file, { force: true });
    now = new Date('2026-12-20T10:00:00Z');
    status = 'signed_out';
    sent = []; events = []; lost = []; work = [];
    sendFails = false; busy = null; browserBusy = false; nextRunAt = null; pending = null;
  });

  it('warns once when the login is lost, again after 24 h, and not after a restart', async () => {
    const first = watch();
    await first.check(false);
    expect(events).toEqual(['lock linkedin', 'check', 'release']);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('нет входа в LinkedIn');
    expect(sent[0]!.keyboard!.flat().map((button) => button.data)).toEqual(['l:br', 'l:in']);

    later(6);
    await first.check(false);
    await checkedByTask();
    const restarted = watch();
    later(17);
    await restarted.check(false);
    expect(sent).toHaveLength(1);
    later(1);
    await restarted.check(false);
    expect(sent).toHaveLength(2);
  });

  it('a check of a running task warns at once', async () => {
    watch();
    await checkedByTask();
    expect(sent.map((message) => message.text)).toEqual([expect.stringContaining('нет входа в LinkedIn')]);
  });

  it('says when the login is back and offers the lost jobs; a login that was there all along is silent', async () => {
    const bot = watch();
    status = 'ok';
    await bot.check(false);
    expect(sent).toEqual([]);
    status = 'signed_out';
    await bot.check(false);
    status = 'ok';
    lost = [line('matched'), line('matched')];
    await bot.check(false);
    expect(sent.at(-1)!.text).toContain('Вход в LinkedIn восстановлен');
    expect(sent.at(-1)!.keyboard).toEqual([[{ text: '↩️ Вернуть в To Apply (2)', data: 'l:rq' }]]);
    expect(events.at(-1)).toBe('requeue true');
    await bot.check(false);
    expect(sent).toHaveLength(2);
    // Lost again: a new transition warns without waiting for 24 h.
    status = 'signed_out';
    await bot.check(false);
    expect(sent).toHaveLength(3);
  });

  it('unknown never claims a sign-out and does not reset what was told', async () => {
    const bot = watch();
    await bot.check(false);
    status = 'unknown';
    await bot.check(false);
    expect(sent).toHaveLength(1);
    await bot.check(true);
    expect(sent[1]!.text).toContain('Это не значит, что вход потерян');
    status = 'signed_out';
    await bot.check(false);
    expect(sent).toHaveLength(2);
  });

  it('answers the owner every time, once per check', async () => {
    const bot = watch();
    bot.checkForOwner();
    await settled();
    bot.checkForOwner();
    await settled();
    expect(sent).toHaveLength(2);
    status = 'ok';
    bot.checkForOwner();
    await settled();
    bot.checkForOwner();
    await settled();
    expect(sent.slice(2).map((message) => message.text)).toEqual([
      expect.stringContaining('восстановлен'), '✅ LinkedIn: вход в браузере агента есть.',
    ]);
    busy = 'занято: apply, запущено 3 мин назад';
    bot.checkForOwner();
    await settled();
    expect(sent.at(-1)!.text).toBe('Вход в LinkedIn не проверен: занято: apply, запущено 3 мин назад. Повторите позже: /login');
  });

  it('checks at start and every 6 h, but never over a task, a held browser or right before a scheduled run', async () => {
    const bot = watch();
    bot.start();
    await settled();
    expect(events).toContain('check');
    expect(pending!.ms).toBe(checkEveryMs);
    events = [];

    for (const block of [() => { busy = 'занято: cycle'; }, () => { busy = null; browserBusy = true; },
      () => { browserBusy = false; nextRunAt = new Date(now.getTime() + 60_000); }]) {
      block();
      pending!.callback();
      await settled();
      expect(events).toEqual([]);
      expect(pending!.ms).toBe(checkRetryMs);
    }
    nextRunAt = new Date(now.getTime() + 3_600_000);
    pending!.callback();
    await settled();
    expect(events).toContain('check');
    bot.stop();
    expect(pending).toBeNull();
  });

  it('a warning Telegram did not take is sent by the next check', async () => {
    const bot = watch();
    sendFails = true;
    await bot.check(false);
    sendFails = false;
    await bot.check(false);
    expect(sent).toHaveLength(1);
  });

  it('returns the lost jobs and says which ones stayed', async () => {
    lost = [line('returned'), line('not_in_tracker', 'в Job-Tracker её уже нет (404)')];
    watch().requeueForOwner();
    await settled();
    expect(events).toEqual(['requeue false']);
    expect(sent[0]!.text).toBe('↩️ Возвращено в To Apply: 1 из 2. Подать — /apply.\n• Node &lt;Dev&gt; — Acme: в Job-Tracker её уже нет (404)');
    expect(requeueResultText([])).toContain('Возвращать нечего');
  });

  it('reads a broken state file as nothing told; /status names every state', () => {
    writeFileSync(file, '{"status":"maybe"');
    expect(linkedinAlertStore(file).load()).toBeNull();
    linkedinAlertStore(file).save({ status: 'signed_out', alertedAt: '2026-12-20T10:00:00.000Z' });
    expect(linkedinAlertStore(file).load()).toEqual({ status: 'signed_out', alertedAt: '2026-12-20T10:00:00.000Z' });
    const checkedAt = '2026-12-20T10:00:00.000Z';
    expect(linkedinStatusLine({ status: 'ok', checkedAt }, 'Europe/Dublin')).toBe('<b>LinkedIn</b>: вход есть, проверено 20.12 10:00');
    expect(linkedinStatusLine({ status: 'signed_out', checkedAt }, 'Europe/Dublin')).toContain('нет входа');
    expect(linkedinStatusLine({ status: 'unknown', checkedAt }, 'Europe/Dublin')).toContain('не удалось');
    expect(linkedinStatusLine({ status: 'unknown', checkedAt: null }, 'Europe/Dublin')).toContain('ещё не проверялся');
  });
});
