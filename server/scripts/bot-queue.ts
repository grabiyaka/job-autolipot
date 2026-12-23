import { BrowserBusyError } from '../plugins/browser-lock.js';
import type { PipelineTask, TaskOptions } from '../src/schedules/ScheduleService.js';
import type { Timer } from './bot-runtime.js';

/**
 * Work that waits for the runner: forms to fill again after the owner's answers, and scheduled runs that came
 * while something else was running. The queue is in memory only: after a restart refills are found again in the
 * database (`ApplicationApi.awaitingRefill`) and scheduled runs by the missed-run check of the Scheduler.
 */

/** One job to fill again: all its questions are answered. */
export type RefillItem = Readonly<{ kind: 'refill'; jobId: string; jobTitle: string; company: string }>;
/** One planned time of a schedule. */
export type ScheduledItem = Readonly<{
  kind: 'schedule'; scheduleId: string; task: PipelineTask; options: TaskOptions; plannedAt: Date;
}>;
export type WaitingItem = RefillItem | ScheduledItem;

export type WaitingQueueDeps = Readonly<{
  /** Nothing runs on the runner. */
  free(): boolean;
  /** Throws BrowserBusyError while another process (a CLI run) holds the agent Chromium. */
  probeBrowser(): void;
  /** The item as it is now; null when it is not to be done any more (the job was filled, the schedule changed or off). */
  current(item: WaitingItem): Promise<WaitingItem | null>;
  /** Starts the item; must take the runner before its first await. */
  start(item: WaitingItem): void;
  /** Keeps the queue's own background work until it settles (shutdown, tests). */
  track(work: Promise<void>): void;
  now(): Date;
  timer: Timer;
  out: Readonly<{ line(text: string): void; warn(text: string): void }>;
}>;

export type WaitingQueueSettings = Readonly<{
  /** Pause before another try while the browser is busy, ms (2 min). */
  browserRetryMs?: number;
  /** Tries while the browser is busy (30, about an hour); then the item starts anyway and reports «занято» itself. */
  browserAttempts?: number;
}>;

type Entry = { item: WaitingItem; attempts: number; notBefore: number };

/** The timer never waits longer than this, so a changed clock or a sleep is noticed. */
const maxDelayMs = 60 * 60_000;

const keyOf = (item: WaitingItem): string => (item.kind === 'refill' ? `refill:${item.jobId}` : `schedule:${item.scheduleId}`);

/** «форма Node Dev — Acme» / «cycle по расписанию», for messages. */
export const waitingLabel = (item: WaitingItem): string =>
  item.kind === 'refill' ? `форма ${item.jobTitle} — ${item.company}` : `${item.task} по расписанию`;

/** A cycle only skips collecting while the browser is busy and scoring does not need it: those do not wait for it. */
const needsBrowser = (item: WaitingItem): boolean => item.kind === 'refill' || (item.task !== 'cycle' && item.task !== 'score');

/** APPLY_MAX_USD_PER_DAY counts UTC days: the limit is free again at the next midnight. */
export const nextBudgetDay = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

export class WaitingQueue {
  private entries: Entry[] = [];
  private handle: unknown = null;
  private picking = false;
  private pauses = 0;
  private closed = false;
  /** The entry started last: when it loses the browser on the way, its count of tries goes on. */
  private started: Entry | null = null;
  /** The daily apply budget is spent: no refill starts before this time. */
  private refillsAfter = 0;

  constructor(private readonly deps: WaitingQueueDeps, private readonly settings: WaitingQueueSettings = {}) {}

  /** What waits, in the order it will start. */
  get waiting(): WaitingItem[] {
    return this.ordered().map((entry) => entry.item);
  }

  /** The end of the budget pause of refills, or null. */
  get refillsPausedUntil(): Date | null {
    return this.refillsAfter > this.deps.now().getTime() ? new Date(this.refillsAfter) : null;
  }

  /** True after `close`: the bot is shutting down. */
  get stopping(): boolean {
    return this.closed;
  }

  /** Puts the item in and starts it when nothing is in the way; one entry per job and per schedule. */
  add(item: WaitingItem): void {
    if (this.closed) return;
    const same = this.entries.find((entry) => keyOf(entry.item) === keyOf(item));
    // A later planned time of a waiting schedule takes the place of the earlier one: still one run.
    if (same) same.item = item;
    else this.entries.push({ item, attempts: 0, notBefore: 0 });
    this.next();
  }

  /**
   * The browser was taken between the check and the start: the item waits for it again.
   * False when its tries are over.
   */
  retry(item: WaitingItem): boolean {
    const attempts = (this.started?.item === item ? this.started.attempts : 0) + 1;
    if (this.closed || attempts >= this.browserAttempts) return false;
    this.putBack({ item, attempts, notBefore: this.deps.now().getTime() + this.browserRetryMs });
    return true;
  }

  /** The daily budget stopped this refill: it and every other refill wait for the next budget day. */
  postponeRefills(item: RefillItem): void {
    this.refillsAfter = nextBudgetDay(this.deps.now()).getTime();
    if (!this.closed) this.putBack({ item, attempts: 0, notBefore: 0 });
  }

  /** Empties the queue (/stop) and returns what was waiting. */
  clear(): WaitingItem[] {
    const dropped = this.waiting;
    this.entries = [];
    this.schedule();
    return dropped;
  }

  /** Nothing starts until the returned function is called (the runner's slot is about to be taken by the owner). */
  pause(): () => void {
    this.pauses++;
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.pauses--;
      this.next();
    };
  }

  /** Shutdown: nothing more starts. */
  close(): void {
    this.closed = true;
    this.entries = [];
    this.schedule();
  }

  /** Called when the runner gets free, something is added or the timer fires. */
  next(): void {
    if (this.closed || this.picking || !this.entries.length) return;
    this.picking = true;
    this.deps.track(this.pick()
      .catch((error: unknown) => {
        this.deps.out.warn(`очередь: ${error instanceof Error ? error.message : error}`);
        // The database failed: not a hot loop, the entries are tried again later.
        const later = this.deps.now().getTime() + this.browserRetryMs;
        for (const entry of this.entries) entry.notBefore = Math.max(entry.notBefore, later);
      })
      .finally(() => {
        this.picking = false;
        // Something was added or the runner got free after the last look.
        if (this.canStart() && this.due()) this.next();
        else this.schedule();
      }));
  }

  private async pick(): Promise<void> {
    while (this.canStart()) {
      const entry = this.due();
      if (!entry) return;
      const { item } = entry;
      const current = await this.deps.current(item);
      // Meanwhile /stop may have emptied the queue, a refill come first or a command taken the runner.
      if (!this.canStart() || this.due() !== entry || entry.item !== item) continue;
      if (!current) {
        this.deps.out.line(`Очередь: ${waitingLabel(item)} — уже не нужно.`);
        this.remove(entry);
        continue;
      }
      if (needsBrowser(item) && entry.attempts + 1 < this.browserAttempts && this.browserBusy(entry)) continue;
      this.remove(entry);
      entry.item = current;
      this.started = entry;
      this.deps.start(current);
    }
  }

  private canStart(): boolean {
    return !this.closed && this.pauses === 0 && this.deps.free();
  }

  /** True when another process holds the browser: the entry waits for its next try. */
  private browserBusy(entry: Entry): boolean {
    try {
      this.deps.probeBrowser();
      return false;
    } catch (error) {
      // Any other failure is the task's to report.
      if (!(error instanceof BrowserBusyError)) return false;
      if (entry.attempts === 0) this.deps.out.line(`Очередь: ${waitingLabel(entry.item)} ждёт — ${error.message}`);
      entry.attempts++;
      entry.notBefore = this.deps.now().getTime() + this.browserRetryMs;
      return true;
    }
  }

  private ordered(): Entry[] {
    return [...this.entries.filter((entry) => entry.item.kind === 'refill'), ...this.entries.filter((entry) => entry.item.kind === 'schedule')];
  }

  private readyAt(entry: Entry): number {
    return entry.item.kind === 'refill' ? Math.max(entry.notBefore, this.refillsAfter) : entry.notBefore;
  }

  private due(): Entry | null {
    const now = this.deps.now().getTime();
    return this.ordered().find((entry) => this.readyAt(entry) <= now) ?? null;
  }

  private putBack(entry: Entry): void {
    if (this.entries.some((other) => keyOf(other.item) === keyOf(entry.item))) return;
    this.entries.unshift(entry);
    this.schedule();
  }

  private remove(entry: Entry): void {
    this.entries = this.entries.filter((other) => other !== entry);
  }

  /** One timer for the nearest entry that waits for a time; the rest wait for the runner to get free. */
  private schedule(): void {
    if (this.handle !== null) { this.deps.timer.clear(this.handle); this.handle = null; }
    if (this.closed || !this.entries.length) return;
    const now = this.deps.now().getTime();
    const delay = Math.min(...this.entries.map((entry) => this.readyAt(entry) - now));
    if (delay <= 0) return;
    this.handle = this.deps.timer.set(() => { this.handle = null; this.next(); this.schedule(); }, Math.min(delay, maxDelayMs));
  }

  private get browserRetryMs(): number {
    return this.settings.browserRetryMs ?? 2 * 60_000;
  }

  private get browserAttempts(): number {
    return this.settings.browserAttempts ?? 30;
  }
}
