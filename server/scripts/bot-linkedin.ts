import { BrowserBusyError } from '../plugins/browser-lock.js';
import type { BrowserLock } from '../plugins/browser-lock.js';
import type { LinkedinAlertState, LinkedinAlertStore } from '../plugins/linkedin-alert-store.js';
import { escapeHtml } from '../plugins/telegram.js';
import type { InlineKeyboard } from '../plugins/telegram.js';
import type { LoginRequeueLine } from '../src/applications/ApplicationTypes.js';
import type { LinkedinLogin, LinkedinLoginApi, LinkedinLoginCheck } from '../src/searches/SearchTypes.js';
import { localTime, minutesAgo } from './bot-commands.js';
import type { Timer } from './bot-runtime.js';
import type { PipelineOutput } from './pipeline-tasks.js';

/**
 * The bot's watch over the LinkedIn login of the agent Chromium: checks it when nothing runs (at start and
 * every 6 h) and on demand, and tells the owner when the login is lost or restored. Checks made by applying
 * and collecting come here through the shared LinkedinLoginService, so their findings are told at once too.
 */

export const linkedinLoginUrl = 'https://www.linkedin.com/login';
/** Session key of the remote browser opened for LinkedIn (a job's session uses its attempt id). */
export const linkedinBrowserKey = 'linkedin';

const hour = 60 * 60_000;
export const checkEveryMs = 6 * hour;
/** The bot was busy, or a scheduled run is about to start: look again soon. */
export const checkRetryMs = 10 * 60_000;
export const remindEveryMs = 24 * hour;
/** An idle check does not start this close to a scheduled run, which would find the bot busy and be missed. */
const scheduleGapMs = 2 * 60_000;

type Message = Readonly<{ text: string; keyboard?: InlineKeyboard }>;

// ── Texts ──

const signedInButton = { text: '✅ Я вошёл', data: 'l:in' };

export const signedOutMessage: Message = {
  text: [
    '⚠️ <b>В браузере агента нет входа в LinkedIn.</b>',
    'Вакансии LinkedIn агенту не отдаются и остаются в To Apply, сбор LinkedIn пропускается; всё остальное работает.',
    '«🖥 Открыть браузер» — войдите в LinkedIn, затем «✅ Я вошёл».',
  ].join('\n'),
  keyboard: [[{ text: '🖥 Открыть браузер', data: 'l:br' }], [signedInButton]],
};

const requeueOffer = (count: number): Pick<Message, 'keyboard'> =>
  (count ? { keyboard: [[{ text: `↩️ Вернуть в To Apply (${count})`, data: 'l:rq' }]] } : {});
const requeueText = (count: number): string[] =>
  (count ? [`Из-за входа в «подать вручную» попало вакансий: ${count}. Вернуть их агенту?`] : []);

export const restoredMessage = (count: number): Message => ({
  text: ['✅ <b>Вход в LinkedIn восстановлен.</b> Отложенные вакансии возьмёт следующий /apply.', ...requeueText(count)].join('\n'),
  ...requeueOffer(count),
});

export const signedInMessage = (count: number): Message => ({
  text: ['✅ LinkedIn: вход в браузере агента есть.', ...requeueText(count)].join('\n'), ...requeueOffer(count),
});

export const unknownMessage = (detail: string): Message => ({
  text: `❔ LinkedIn: проверить вход не удалось${detail ? ` (${escapeHtml(detail)})` : ''}. Это не значит, что вход потерян; повторить — /login.`,
});

/** The remote browser opened on LinkedIn's login page. */
export function linkedinBrowserMessage(link: string, idleMinutes: number): Message {
  const open = link.startsWith('https://') ? { text: '🖥 Открыть', webApp: link } : { text: '🖥 Открыть', url: link };
  return {
    text: `🖥 Браузер открыт: LinkedIn. Войдите в аккаунт, затем «✅ Я вошёл». Сессия закроется через ${idleMinutes} мин без действий.`,
    keyboard: [[open], [signedInButton, { text: '✖️ Закрыть', data: 'l:bx' }]],
  };
}

/** The LinkedIn line of /status. */
export function linkedinStatusLine(login: LinkedinLogin, timezone: string): string {
  if (!login.checkedAt) return '<b>LinkedIn</b>: вход ещё не проверялся (/login)';
  const state = { ok: 'вход есть', signed_out: '⚠️ нет входа (/login)', unknown: 'проверить вход не удалось (/login)' }[login.status];
  return `<b>LinkedIn</b>: ${state}, проверено ${localTime(login.checkedAt, timezone)}`;
}

export function requeueResultText(lines: readonly LoginRequeueLine[]): string {
  if (!lines.length) return 'Возвращать нечего: вакансий, ушедших в «подать вручную» из-за входа, нет.';
  const left = lines.filter((line) => line.outcome !== 'returned');
  return [
    `↩️ Возвращено в To Apply: ${lines.length - left.length} из ${lines.length}. Подать — /apply.`,
    ...left.map((line) => `• ${escapeHtml(line.title)} — ${escapeHtml(line.company)}: ${escapeHtml(line.message ?? line.outcome)}`),
  ].join('\n');
}

// ── Watch ──

export type LinkedinWatchDeps = Readonly<{
  login: LinkedinLoginApi;
  store: LinkedinAlertStore;
  /** The bot's «one task at a time» slot. */
  runner: Readonly<{
    busyText(): string | null;
    exclusive<T>(label: string, action: (signal: AbortSignal) => Promise<T>): Promise<{ result: T } | null>;
  }>;
  lockBrowser(task: string): BrowserLock;
  /** Lists (dry run) or returns the jobs lost to the missing login. */
  requeue(dryRun: boolean): Promise<LoginRequeueLine[]>;
  /** The nearest scheduled run. */
  nextRunAt(): Date | null;
  send(message: Message): Promise<void>;
  /** Work the bot waits for on shutdown. */
  track(work: Promise<void>): void;
  now(): Date;
  timer: Timer;
  out: PipelineOutput;
}>;

export class LinkedinWatch {
  private told: LinkedinAlertState | null;
  private handle: unknown = null;
  private stopped = false;
  /** True during a check of its own, whose result `check` reports itself. */
  private checking = false;
  /** One report at a time, so two results in a row do not both warn. */
  private reports: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LinkedinWatchDeps) {
    this.told = deps.store.load();
    deps.login.subscribe((result) => { if (!this.checking) deps.track(this.report(result, false)); });
  }

  /** The first idle check now, then every 6 h. */
  start(): void {
    this.deps.track(this.idleCheck());
  }

  stop(): void {
    this.stopped = true;
    if (this.handle !== null) this.deps.timer.clear(this.handle);
    this.handle = null;
  }

  /**
   * Checks now unless something runs or holds the browser; returns why it could not. `asked` — the owner waits
   * for the answer, so it is always told; otherwise only news are.
   */
  async check(asked: boolean): Promise<string | null> {
    const run = await this.deps.runner.exclusive('проверка входа в LinkedIn', async (signal): Promise<LinkedinLoginCheck | string> => {
      let lock: BrowserLock;
      try { lock = this.deps.lockBrowser('linkedin'); } catch (error) {
        if (!(error instanceof BrowserBusyError)) throw error;
        return `занято: браузер — ${error.holder.task}, запущено ${minutesAgo(error.holder.startedAt, this.deps.now())} мин назад`;
      }
      this.checking = true;
      try { return await this.deps.login.check(signal); } finally {
        this.checking = false;
        lock.release();
      }
    });
    if (!run) return this.deps.runner.busyText() ?? 'занято';
    if (typeof run.result === 'string') return run.result;
    await this.report(run.result, asked);
    return null;
  }

  /** `check` for /login and «✅ Я вошёл»: in the background, a busy bot is told too. */
  checkForOwner(): void {
    this.deps.track((async () => {
      try {
        const busy = await this.check(true);
        if (busy) await this.deps.send({ text: `Вход в LinkedIn не проверен: ${escapeHtml(busy)}. Повторите позже: /login` });
      } catch (error) { this.warn(error); }
    })());
  }

  /** «↩️ Вернуть в To Apply»: only Job-Tracker and the database, so a running task does not matter. */
  requeueForOwner(): void {
    this.deps.track((async () => {
      try {
        let text: string;
        try { text = requeueResultText(await this.deps.requeue(false)); } catch (error) {
          text = `Не возвращено: ${escapeHtml(error instanceof Error ? error.message : String(error))}`;
        }
        await this.deps.send({ text });
      } catch (error) { this.warn(error); }
    })());
  }

  private async idleCheck(): Promise<void> {
    let done = false;
    try {
      const next = this.deps.nextRunAt();
      const soon = next !== null && next.getTime() - this.deps.now().getTime() < scheduleGapMs;
      done = !soon && await this.check(false) === null;
    } catch (error) { this.warn(error); }
    if (this.stopped) return;
    this.handle = this.deps.timer.set(() => { this.deps.track(this.idleCheck()); }, done ? checkEveryMs : checkRetryMs);
  }

  private report(result: LinkedinLoginCheck, asked: boolean): Promise<void> {
    this.reports = this.reports.then(() => this.tell(result, asked)).catch((error: unknown) => this.warn(error));
    return this.reports;
  }

  /** The state is remembered only after its message went out: a failed one is sent again by the next check. */
  private async tell(result: LinkedinLoginCheck, asked: boolean): Promise<void> {
    const { send } = this.deps;
    const lost = this.told?.status === 'signed_out';
    if (result.status === 'unknown') {
      this.deps.out.warn(`LinkedIn: вход не проверен: ${result.detail}`);
      if (asked) await send(unknownMessage(result.detail));
      return;
    }
    if (result.status === 'signed_out') {
      const alertedAt = lost && this.told?.alertedAt ? Date.parse(this.told.alertedAt) : null;
      const now = this.deps.now();
      if (!asked && alertedAt !== null && now.getTime() - alertedAt < remindEveryMs) return;
      await send(signedOutMessage);
      this.remember({ status: 'signed_out', alertedAt: now.toISOString() });
      return;
    }
    if (lost) await send(restoredMessage(await this.lostJobs()));
    else if (asked) await send(signedInMessage(await this.lostJobs()));
    if (this.told?.status !== 'ok') this.remember({ status: 'ok', alertedAt: null });
  }

  /** How many jobs the button would return; an error only hides the button. */
  private async lostJobs(): Promise<number> {
    try { return (await this.deps.requeue(true)).length; } catch (error) { this.warn(error); return 0; }
  }

  private remember(state: LinkedinAlertState): void {
    this.told = state;
    try { this.deps.store.save(state); } catch (error) { this.warn(error); }
  }

  private warn(error: unknown): void {
    this.deps.out.warn(`LinkedIn: ${error instanceof Error ? error.message : error}`);
  }
}
