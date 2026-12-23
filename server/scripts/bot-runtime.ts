import type { BrowserLock } from '../plugins/browser-lock.js';
import type { LinkedinAlertStore } from '../plugins/linkedin-alert-store.js';
import type { RemoteBrowserEnd, RemoteBrowserPort, RemoteBrowserSession } from '../plugins/remote-browser.js';
import { BrowserBusyError } from '../plugins/browser-lock.js';
import { escapeHtml } from '../plugins/telegram.js';
import type { InlineKeyboard, TelegramClient, TelegramUpdate } from '../plugins/telegram.js';
import { ApplicationError } from '../framework/core/errors.js';
import type { Actor } from '../framework/core/actor.js';
import type { AnswerApi, Answer } from '../src/answers/AnswerTypes.js';
import type { ApplicationApi, ApplicationView, FillReport, QuestionView, RefillJob, SubmittedView } from '../src/applications/ApplicationTypes.js';
import type { JobService } from '../src/jobs/JobService.js';
import { DEFAULT_TASK_MINUTES, EARLY_WAKE_MS, taskOptions } from '../src/schedules/ScheduleService.js';
import type { MissedRun, PipelineTask, Schedule, ScheduleService, TaskOptions, TaskRunStatus, TaskTrigger } from '../src/schedules/ScheduleService.js';
import type { ScoringLine } from '../src/scoring/ScoringService.js';
import { agentSourceId } from '../src/searches/AgentSites.js';
import type { SearchService } from '../src/searches/SearchService.js';
import type { LinkedinLoginApi, Logger } from '../src/searches/SearchTypes.js';
import {
  answersText, applyReportLines, browserLabel, browserOpenedMessage, helpText, manualMessage, menuCommands, minutesAgo, progressText, questionMessage, readyMessage, submitLabel, submitResultText, submittedMessage, parseCallback, parseCommand, queuedText, scheduleLine, scheduleSaved, schedulesMessage, searchesMessage,
  searchLine, statusText,
} from './bot-commands.js';
import type { ApplicationAction, BotCommand, LinkedinAction, TaskProgress } from './bot-commands.js';
import { WaitingQueue, waitingLabel } from './bot-queue.js';
import type { RefillItem, WaitingItem } from './bot-queue.js';
import { linkedinBrowserKey, linkedinBrowserMessage, linkedinLoginUrl, linkedinStatusLine, LinkedinWatch } from './bot-linkedin.js';
import { cycleSummaryLines, huntSummaryLines, queuedCount, scoringProblems, scoringSummaryLines, searchReportLines } from './pipeline-cli.js';
import type { CycleScore, CycleStage, StopWording } from './pipeline-cli.js';
import { collectJobs, runCycle, runHunt, scoreOwners } from './pipeline-tasks.js';
import type { CollectorPort, HunterPort, PipelineOutput, ScorerPort } from './pipeline-tasks.js';

/**
 * The bot process without its entry point: one task at a time, the schedule timer and the command
 * dispatcher. Everything outside (Telegram, services, clock, timers) is passed in, so tests run it on fakes.
 */

export const botStopWording: StopWording = {
  collect: 'остановлен (/stop или предел времени)',
  score: 'остановлен по /stop или по времени',
};

/** When a scheduled run reports: `changes` — new queued jobs or problems only; `always` — after every run. */
export type ScheduledReportPolicy = 'changes' | 'always';

export type BotOwner = Actor & Readonly<{ email: string }>;

export type PipelinePorts = Readonly<{
  trackerConfigured: boolean;
  /** Throws BrowserBusyError when another task of this app holds the agent Chromium. */
  lockBrowser(task: string): BrowserLock;
  /** `log` gets the collector's page lines (the bot keeps the last one for /status). */
  openCollector(log?: Logger): CollectorPort;
  /** The agent collector of hunt; `log` gets its progress lines like the collector's. */
  openHunter(log?: Logger): HunterPort;
  openScorer(): ScorerPort & Readonly<{ close(): Promise<void> }>;
}>;

export type BotServices = Readonly<{
  jobs: Pick<JobService, 'summary' | 'list'>;
  searches: Pick<SearchService, 'list' | 'create' | 'update' | 'remove'>;
  answers: Readonly<{ list(actor: Actor): Promise<Answer[]> }> & Pick<AnswerApi, 'upsert'>;
  schedules: Pick<ScheduleService,
    'list' | 'put' | 'setEnabled' | 'setEnabledById' | 'remove' | 'find' | 'nextRun' | 'missedRun' | 'startRun' | 'finishRun' | 'recordBusy' | 'recentRuns'>;
  pipeline: PipelinePorts;
  /** Applying: fill runs as the `apply` task, ✅ / ❌ buttons and replies to the agent's questions. */
  applications: Pick<ApplicationApi,
    'fillNext' | 'submit' | 'markManualApplied' | 'reject' | 'answerQuestion' | 'pending' | 'setQuestionMessage' | 'findQuestionByMessage'
    | 'awaitingRefill' | 'dropRefill' | 'restoreRefill' | 'requeueLoginManual'>;
  /** The agent's Chromium from the phone for a `manual` job (REMOTE_BROWSER_PUBLIC_URL); null — not set up. */
  remoteBrowser?: RemoteBrowserPort | null;
  /** The LinkedIn login of the agent Chromium, shared with applying and collecting; `latest()` is its last known state. */
  linkedin?: LinkedinLoginApi;
  /** What the owner was last told about it; needed with `linkedin`. */
  linkedinAlerts?: LinkedinAlertStore;
}>;

// ── One task at a time ──

export type TaskOutcome = Readonly<{
  task: PipelineTask;
  trigger: TaskTrigger;
  status: Exclude<TaskRunStatus, 'running'>;
  /** Report lines (plain text, not escaped). */
  lines: string[];
  /** Jobs that went to queued in this run. */
  queued: number;
  /** Errors worth a message even after a quiet scheduled run. */
  problems: boolean;
  minutes: number;
  /** Apply runs: the forms waiting for ✅, the agent's questions and the jobs to apply to by hand, each its own message. */
  apply?: ApplyMessages;
}>;

export type ApplyMessages = Readonly<{
  ready: readonly ApplicationView[]; questions: readonly QuestionView[]; manual: readonly ApplicationView[];
  /** Forms the agent sent itself (APPLY_AUTO_SUBMIT); /pending has none. */
  submitted?: readonly SubmittedView[];
}>;

type Current = { task: string; trigger: TaskTrigger; startedAt: Date; controller: AbortController; progress: TaskProgress };

const scoredMarks: Record<ScoringLine['outcome'], string> = { queued: '+', rejected: '−', skipped: '=', changed: '~', error: '!' };
const scoredName = (line: ScoringLine): string =>
  `${scoredMarks[line.outcome]} ${'score' in line ? `${line.score} ` : ''}${line.title} — ${line.company}`;

export class TaskRunner {
  private current: Current | null = null;
  /** Called each time the runner gets free: the waiting queue starts its next item. */
  onIdle: () => void = () => {};

  constructor(
    private readonly owner: BotOwner,
    private readonly services: Pick<BotServices, 'schedules' | 'pipeline'> & Partial<Pick<BotServices, 'applications'>>,
    private readonly now: () => Date,
    private readonly out: PipelineOutput,
  ) {}

  /** «занято: cycle, запущено 3 мин назад», or null when nothing runs. */
  busyText(): string | null {
    const current = this.current;
    return current ? `занято: ${current.task}, запущено ${minutesAgo(current.startedAt, this.now())} мин назад` : null;
  }

  /** The running task (or exclusive action) and when it started, for the Job-Tracker heartbeat; null when idle. */
  get active(): Readonly<{ task: string; startedAt: Date }> | null {
    return this.current ? { task: this.current.task, startedAt: this.current.startedAt } : null;
  }

  /** For /status: the running task with its stage and last step (plain text), or null when idle. */
  progressText(): string | null {
    return this.current ? progressText(this.current.progress, this.now()) : null;
  }

  private start(task: string, trigger: TaskTrigger): Current {
    const startedAt = this.now();
    const progress: TaskProgress = {
      task, startedAt, stage: task === 'apply' ? 'apply' : null, stageStartedAt: task === 'apply' ? startedAt : null,
      collectLine: null, scored: 0, queued: 0, lastScored: null,
    };
    this.current = { task, trigger, startedAt, controller: new AbortController(), progress };
    return this.current;
  }

  /** The run's output: printed as before, and every step updates the progress /status shows. */
  private tracked(current: Current): { out: PipelineOutput; log: Logger } {
    const update = (change: Partial<TaskProgress>) => { current.progress = { ...current.progress, ...change }; };
    return {
      out: {
        line: this.out.line,
        warn: this.out.warn,
        step: (step) => {
          if (step.kind === 'stage') {
            if (current.progress.stage !== step.stage) update({ stage: step.stage, stageStartedAt: this.now() });
            return;
          }
          const { scored, queued } = current.progress;
          update({ scored: scored + 1, queued: queued + (step.line.outcome === 'queued' ? 1 : 0), lastScored: scoredName(step.line) });
        },
      },
      log: {
        info: (text) => { this.out.line(text); update({ collectLine: text }); },
        warn: (text) => { this.out.warn(text); update({ collectLine: `⚠️ ${text}` }); },
      },
    };
  }

  /** Aborts the running task; it finishes the current page or job first. Returns its name, null when idle. */
  stop(): string | null {
    if (!this.current) return null;
    this.current.controller.abort();
    return this.current.task;
  }

  async run(task: PipelineTask, trigger: TaskTrigger, options: TaskOptions, scheduleId: string | null = null): Promise<TaskOutcome> {
    const busy = this.busyText();
    if (busy) return this.busy(task, trigger, scheduleId, busy);

    // Collecting and hunting need the browser for the whole run; a cycle takes the lock itself and only skips
    // collecting when it is busy.
    let lock: BrowserLock | null = null;
    if (task === 'collect' || task === 'hunt') {
      try { lock = this.services.pipeline.lockBrowser(task); } catch (error) {
        if (!(error instanceof BrowserBusyError)) throw error;
        const { holder } = error;
        return this.busy(task, trigger, scheduleId,
          `занято: браузер — ${holder.task} (pid ${holder.pid}), запущено ${minutesAgo(holder.startedAt, this.now())} мин назад`);
      }
    }

    const current = this.start(task, trigger);
    const { startedAt } = current;
    let runId: string | null = null;
    let outcome: Omit<TaskOutcome, 'task' | 'trigger' | 'minutes'>;
    try {
      runId = (await this.services.schedules.startRun(this.owner, task, trigger, scheduleId)).id;
      outcome = await this.execute(task, options, current);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof BrowserBusyError) {
        // apply takes the browser lock inside the service.
        outcome = { status: 'busy', lines: [`занято: ${message}`], queued: 0, problems: true };
      } else {
        this.out.warn(`${task}: ${message}`);
        outcome = { status: 'error', lines: [`ошибка: ${message}`], queued: 0, problems: true };
      }
    } finally {
      lock?.release();
      this.current = null;
    }
    if (runId) {
      try { await this.services.schedules.finishRun(this.owner, runId, outcome.status, outcome.lines.join('\n')); } catch (error) {
        this.out.warn(`не удалось записать итог запуска: ${error instanceof Error ? error.message : error}`);
      }
    }
    this.onIdle();
    return { ...outcome, task, trigger, minutes: minutesAgo(startedAt, this.now()) };
  }

  /**
   * Another exclusive action (the submit after ✅) under the same "one at a time" rule as the tasks.
   * Returns null and does not run it when something is running.
   */
  async exclusive<T>(label: string, action: (signal: AbortSignal) => Promise<T>): Promise<{ result: T } | null> {
    if (this.current) return null;
    const { controller } = this.start(label, 'manual');
    try {
      return { result: await action(controller.signal) };
    } finally {
      this.current = null;
      this.onIdle();
    }
  }

  /**
   * A long exclusive slot that is not a task run (the remote browser): held until `release`. /stop (and
   * shutdown) abort its signal. Null when something is running.
   */
  hold(label: string): Readonly<{ signal: AbortSignal; release(): void }> | null {
    if (this.current) return null;
    const current = this.start(label, 'manual');
    return { signal: current.controller.signal, release: () => { if (this.current === current) { this.current = null; this.onIdle(); } } };
  }

  /** Whether a task is running now. */
  get running(): boolean {
    return this.current !== null;
  }

  private async busy(task: PipelineTask, trigger: TaskTrigger, scheduleId: string | null, text: string): Promise<TaskOutcome> {
    await this.services.schedules.recordBusy(this.owner, task, trigger, scheduleId, text);
    return { task, trigger, status: 'busy', lines: [text], queued: 0, problems: true, minutes: 0 };
  }

  private async execute(task: PipelineTask, options: TaskOptions, current: Current): Promise<Omit<TaskOutcome, 'task' | 'trigger' | 'minutes'>> {
    const { pipeline } = this.services;
    const { controller } = current;
    const { out, log } = this.tracked(current);
    const minutes = options.maxMinutes ?? DEFAULT_TASK_MINUTES;
    const deadline = AbortSignal.timeout(minutes * 60_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const stopped = () => (controller.signal.aborted ? 'остановлено по /stop' : deadline.aborted ? `истёк предел ${minutes} мин` : null);
    const finalStatus = (failed: boolean): Exclude<TaskRunStatus, 'running'> => (signal.aborted ? 'aborted' : failed ? 'error' : 'ok');
    const scoreInput = {
      dryRun: false, push: true,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.threshold !== undefined ? { threshold: options.threshold } : {}),
    };

    if (task === 'apply') {
      const applications = this.services.applications;
      if (!applications) throw new Error('подача не подключена к боту');
      const report = await applications.fillNext(this.owner.id, { signal, ...(options.limit !== undefined ? { limit: options.limit } : {}) });
      const failed = report.lines.some((line) => line.status === 'failed') || report.resent.some((item) => !item.ok);
      return {
        status: signal.aborted ? 'aborted' : 'ok', lines: applyReportLines(report), queued: 0,
        // A lost login has its own warning; an unknown one has none, so a quiet scheduled run reports it.
        problems: failed || report.stopped === 'budget' || report.heldLinkedin?.login === 'unknown',
        apply: { ready: report.ready, questions: report.questions, manual: report.manual, submitted: report.submitted },
      };
    }

    if (task === 'collect') {
      const collector = pipeline.openCollector(log);
      try {
        const run = await collectJobs(collector, {
          adHoc: null, ownerId: this.owner.id, signal, dryRun: false, easyApplyOnly: options.easyApply ?? false,
        }, out, botStopWording);
        const lines = run.reports.length
          ? run.reports.flatMap((report) => searchReportLines(report, false, botStopWording))
          : ['Включённых сохранённых поисков нет: /searches'];
        return { status: finalStatus(run.failed), lines, queued: 0, problems: run.failed };
      } finally { await collector.close(); }
    }

    const scorer = pipeline.openScorer();
    try {
      if (task === 'score') {
        if (!pipeline.trackerConfigured) {
          return { status: 'error', lines: ['Job-Tracker не настроен (JOB_TRACKER_URL, JOB_TRACKER_TOKEN): профиль для оценки берётся оттуда.'], queued: 0, problems: true };
        }
        const run = await scoreOwners(scorer, [this.owner], { ...scoreInput, signal, namedOwner: true, announceEmpty: false }, out, botStopWording);
        const stage: CycleStage<CycleScore> = { ran: true, result: run.result };
        const lines = run.result.reports.length
          ? run.result.reports.flatMap((report) => [
            ...(report.lines.length || report.stopped !== 'end' ? [] : ['новых вакансий для оценки нет']),
            ...scoringSummaryLines(report, true, botStopWording).map((line) => line.trim())])
          : run.result.skippedOwners.map((owner) => `пропущен: ${owner.reason}`);
        return { status: finalStatus(run.failed), lines, queued: queuedCount(stage), problems: run.failed || scoringProblems(stage) > 0 || pushFailed(stage) };
      }

      if (task === 'hunt') {
        // limit is the number of descriptions per search here, not a scoring limit.
        const { limit: _limit, ...score } = scoreInput;
        const result = await runHunt({
          owner: this.owner, adHoc: null, skipScore: false, score, signal, stopped, trackerConfigured: pipeline.trackerConfigured,
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          openHunter: () => pipeline.openHunter(log), scorer, activeUsers: async () => [this.owner],
        }, out, botStopWording);
        return {
          status: finalStatus(result.failed),
          lines: huntSummaryLines(result.hunt, result.score, botStopWording),
          queued: queuedCount(result.score),
          problems: result.failed || scoringProblems(result.score) > 0 || pushFailed(result.score),
        };
      }

      const result = await runCycle({
        owner: this.owner, adHoc: null, skipCollect: options.skipCollect ?? false, easyApplyOnly: options.easyApply ?? false,
        score: scoreInput, signal, stopped, trackerConfigured: pipeline.trackerConfigured,
        lockBrowser: () => pipeline.lockBrowser('cycle'),
        openCollector: () => pipeline.openCollector(log),
        scorer, activeUsers: async () => [this.owner],
      }, out, botStopWording);
      const collectFailed = result.collect.ran && result.collect.result.reports.some((report) => report.stopped === 'error');
      return {
        status: finalStatus(result.failed),
        lines: cycleSummaryLines(result.collect, result.score, botStopWording),
        queued: queuedCount(result.score),
        problems: result.failed || collectFailed || scoringProblems(result.score) > 0 || pushFailed(result.score),
      };
    } finally { await scorer.close(); }
  }
}

const pushFailed = (score: CycleStage<CycleScore>): boolean =>
  score.ran && score.result.reports.some((report) => Boolean(report.push?.error));

/** Manual runs and problems always report; a quiet scheduled run only under `always`. */
export function shouldReport(outcome: TaskOutcome, policy: ScheduledReportPolicy): boolean {
  if (outcome.trigger === 'manual' || policy === 'always') return true;
  return outcome.status !== 'ok' || outcome.problems || outcome.queued > 0
    || Boolean(outcome.apply && (outcome.apply.ready.length || outcome.apply.questions.length || outcome.apply.manual.length
      || outcome.apply.submitted?.length));
}

const outcomeMarks: Record<TaskOutcome['status'], string> = { ok: '✅', error: '⚠️', aborted: '⏹', busy: '⛔' };

export function reportText(outcome: TaskOutcome, queued: readonly Parameters<typeof queuedText>[0][number][]): string {
  const trigger = outcome.trigger === 'manual' ? 'вручную' : 'по расписанию';
  const head = `${outcomeMarks[outcome.status]} <b>${outcome.task}</b> ${trigger}${outcome.status === 'busy' ? '' : `, ${outcome.minutes} мин`}`;
  const body = outcome.lines.map(escapeHtml).join('\n');
  const top = outcome.queued > 0 && queued.length ? `\n\n${queuedText(queued, `Новых в queued: ${outcome.queued}. Лучшие отобранные`)}` : '';
  return `${head}\n${body}${top}`;
}

/** The report as plain text (Job-Tracker shows no HTML): the same head and lines, the count of new queued jobs. */
export function reportPlainText(outcome: TaskOutcome): string {
  const trigger = outcome.trigger === 'manual' ? 'вручную' : 'по расписанию';
  const head = `${outcomeMarks[outcome.status]} ${outcome.task} ${trigger}${outcome.status === 'busy' ? '' : `, ${outcome.minutes} мин`}`;
  const queued = outcome.queued > 0 ? [`Новых в queued: ${outcome.queued}.`] : [];
  return [head, ...outcome.lines, ...queued].join('\n');
}

// ── Schedule timer ──

export type Timer = Readonly<{
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}>;

export const realTimer: Timer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export type SchedulerDeps = Readonly<{
  list(): Promise<Schedule[]>;
  find(id: string): Promise<Schedule | null>;
  nextRun(schedule: Schedule, after: Date): Date | null;
  /** The latest planned time that passed without a run, and whether it is too old to be caught up. */
  missed(schedule: Schedule, now: Date): MissedRun | null;
  fire(schedule: Schedule, plannedAt: Date): void;
  now(): Date;
  timer: Timer;
  warn(message: string): void;
  /** A timer later than this means the machine slept: the missed-run check decides instead of the plan. */
  graceMs?: number;
  /** The timer never waits longer than this, so a changed clock is noticed. */
  maxDelayMs?: number;
}>;

/**
 * One setTimeout for the nearest run of all enabled schedules. Planned again at start, after every
 * change and after every run. Runs missed while the bot was off or the machine slept are caught up by
 * `catchUp`: once per schedule, for its latest planned time. No planned time fires twice.
 */
export class Scheduler {
  private handle: unknown = null;
  private plan: { at: Date; ids: string[] } | null = null;
  private stopped = false;
  /** The latest refresh wins: changes from Telegram, Job-Tracker and the timer itself may overlap. */
  private refreshes = 0;
  /** The planned time each schedule fired for last. */
  private readonly fired = new Map<string, number>();

  constructor(private readonly deps: SchedulerDeps) {}

  /** The planned time, for /status and tests. */
  get nextAt(): Date | null {
    return this.plan?.at ?? null;
  }

  async refresh(after?: Date): Promise<void> {
    if (this.handle !== null) { this.deps.timer.clear(this.handle); this.handle = null; }
    this.plan = null;
    if (this.stopped) return;
    const refresh = ++this.refreshes;
    const schedules = await this.deps.list();
    if (this.stopped || refresh !== this.refreshes) return;
    const now = this.deps.now();
    const from = after && after > now ? after : now;
    let plan: { at: Date; ids: string[] } | null = null;
    for (const schedule of schedules) {
      const next = this.deps.nextRun(schedule, from);
      if (!next) continue;
      if (!plan || next < plan.at) plan = { at: next, ids: [schedule.id] };
      else if (next.getTime() === plan.at.getTime()) plan.ids.push(schedule.id);
    }
    this.plan = plan;
    if (!plan) return;
    const delay = Math.min(Math.max(plan.at.getTime() - now.getTime(), 0), this.deps.maxDelayMs ?? 60 * 60_000);
    this.handle = this.deps.timer.set(() => { void this.tick().catch((error: unknown) => this.deps.warn(`расписание: ${error instanceof Error ? error.message : error}`)); }, delay);
  }

  async tick(): Promise<void> {
    this.handle = null;
    const plan = this.plan;
    const now = this.deps.now();
    // Node may wake a moment early; a wake-up long before the plan is the maxDelay re-check.
    if (!plan || now.getTime() < plan.at.getTime() - EARLY_WAKE_MS) { await this.refresh(); return; }
    const late = now.getTime() - plan.at.getTime();
    if (late > (this.deps.graceMs ?? 5 * 60_000)) {
      await this.catchUp();
    } else {
      for (const id of plan.ids) {
        // The schedule may have been changed or switched off since it was planned.
        const schedule = await this.deps.find(id);
        const before = new Date(plan.at.getTime() - 1);
        if (schedule && this.deps.nextRun(schedule, before)?.getTime() === plan.at.getTime()) this.fire(schedule, plan.at);
      }
    }
    await this.refresh(plan.at);
  }

  /** Startup and waking from sleep: fires the latest missed time of each schedule unless it is too old. */
  async catchUp(): Promise<void> {
    for (const schedule of await this.deps.list()) {
      if (this.stopped) return;
      const now = this.deps.now();
      const missed = this.deps.missed(schedule, now);
      if (!missed) continue;
      const late = `${missed.at.toISOString()} (опоздание ${Math.round((now.getTime() - missed.at.getTime()) / 60_000)} мин)`;
      if (missed.skip) {
        this.deps.warn(`пропущен запуск по расписанию: ${schedule.task} ${late}`);
      } else if (this.fire(schedule, missed.at)) {
        this.deps.warn(`догоняю пропущенный запуск по расписанию: ${schedule.task} ${late}`);
      }
    }
  }

  private fire(schedule: Schedule, plannedAt: Date): boolean {
    if (this.stopped || this.fired.get(schedule.id) === plannedAt.getTime()) return false;
    this.fired.set(schedule.id, plannedAt.getTime());
    this.deps.fire(schedule, plannedAt);
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.handle !== null) this.deps.timer.clear(this.handle);
    this.handle = null;
    this.plan = null;
  }
}

// ── Commands from Telegram ──

export type BotSettings = Readonly<{
  chatId: number;
  timezone: string;
  reportPolicy: ScheduledReportPolicy;
  /** Commands older than this (sent while the bot was off) are ignored, so a restart does not replay /run. */
  staleAfterSeconds?: number;
}>;

/** How long the remote browser stays open without actions, for the messages. */
const remoteBrowserIdleMinutes = 30;

type BrowserCloseReason = RemoteBrowserEnd | 'closed' | 'stop' | 'ready' | 'failed';

/** The open remote browser session: one at a time, holding the runner's slot and the browser lock. */
type OpenBrowser = {
  /** The attempt it was opened for, or linkedinBrowserKey. */
  key: string;
  label: string;
  session: RemoteBrowserSession | null;
  lock: BrowserLock;
  release(): void;
  closing: Promise<void> | null;
};

/** What the remote browser opens, and the message that gives the owner its page. */
type BrowserTarget = Readonly<{ url: string; message(link: string): Readonly<{ text: string; keyboard?: InlineKeyboard }> }>;

export class TelegramBot {
  readonly runner: TaskRunner;
  readonly scheduler: Scheduler;
  /** Refills after answers and scheduled runs that wait for the runner (docs/telegram.md). */
  readonly queue: WaitingQueue;
  /** Watches the LinkedIn login; null when the bot was built without it. */
  readonly linkedin: LinkedinWatch | null;
  private offset = 0;
  private tasks = new Set<Promise<void>>();
  private browser: OpenBrowser | null = null;

  constructor(
    private readonly telegram: TelegramClient,
    private readonly owner: BotOwner,
    private readonly services: BotServices,
    private readonly settings: BotSettings,
    private readonly runtime: Readonly<{ now: () => Date; timer: Timer; out: PipelineOutput }>,
  ) {
    this.runner = new TaskRunner(owner, services, runtime.now, runtime.out);
    this.scheduler = new Scheduler({
      list: async () => (await services.schedules.list(owner)).filter((schedule) => schedule.enabled),
      find: (id) => services.schedules.find(owner, id),
      nextRun: (schedule, after) => services.schedules.nextRun(schedule, after),
      missed: (schedule, now) => services.schedules.missedRun(schedule, now),
      fire: (schedule, plannedAt) => this.queue.add({ kind: 'schedule', scheduleId: schedule.id, task: schedule.task, options: schedule.options, plannedAt }),
      now: runtime.now,
      timer: runtime.timer,
      warn: runtime.out.warn,
    });
    this.queue = new WaitingQueue({
      free: () => !this.runner.running,
      probeBrowser: () => services.pipeline.lockBrowser('queue').release(),
      current: (item) => this.currentItem(item),
      start: (item) => this.startWaiting(item),
      track: (work) => this.track(work),
      now: runtime.now,
      timer: runtime.timer,
      out: runtime.out,
    });
    this.runner.onIdle = () => this.queue.next();
    this.linkedin = services.linkedin && services.linkedinAlerts ? new LinkedinWatch({
      login: services.linkedin, store: services.linkedinAlerts, runner: this.runner,
      lockBrowser: (task) => services.pipeline.lockBrowser(task),
      requeue: (dryRun) => services.applications.requeueLoginManual(owner.id, { dryRun }),
      nextRunAt: () => this.scheduler.nextAt,
      send: async (message) => { await telegram.sendMessage(settings.chatId, message.text, message.keyboard ? { keyboard: message.keyboard } : {}); },
      track: (work) => this.track(work),
      now: runtime.now, timer: runtime.timer, out: runtime.out,
    }) : null;
  }

  // ── Waiting queue ──

  /** After a start: refills the last process did not get to, then the schedule and the runs it missed. */
  async resume(): Promise<void> {
    const refills = await this.services.applications.awaitingRefill(this.owner.id);
    if (refills.length) this.runtime.out.line(`Формы с готовыми ответами, не заполненные до перезапуска: ${refills.length} — заполняю по очереди.`);
    for (const job of refills) this.refill(job);
    await this.scheduler.refresh();
    await this.scheduler.catchUp();
  }

  /** Shutdown: nothing new starts, the running task finishes its step. What waits is found again by `resume`. */
  shutdown(): void {
    this.queue.close();
    this.scheduler.stop();
    this.runner.stop();
  }

  /**
   * /stop from Telegram or the Job-Tracker page: aborts the running task and takes everything waiting off the
   * queue, so nothing starts right after it. Dropped jobs stay queued for the next apply run; neither they nor
   * the dropped scheduled runs come back after a restart.
   */
  async stop(): Promise<Readonly<{ task: string | null; dropped: readonly string[] }>> {
    const dropped = this.queue.clear();
    const task = this.runner.stop();
    for (const item of dropped) {
      try {
        if (item.kind === 'refill') await this.services.applications.dropRefill(this.owner.id, item.jobId);
        else await this.services.schedules.recordBusy(this.owner, item.task, 'schedule', item.scheduleId, 'снято с очереди по /stop');
      } catch (error) {
        this.runtime.out.warn(`/stop: ${waitingLabel(item)}: ${error instanceof Error ? error.message : error}`);
      }
    }
    return { task, dropped: dropped.map(waitingLabel) };
  }

  /** Puts the job's refill in the queue; it starts at once when nothing is in the way. */
  refill({ jobId, jobTitle, company }: RefillJob): void {
    this.queue.add({ kind: 'refill', jobId, jobTitle, company });
  }

  /** Why a refill would not start right now («занято: …»), or null. */
  refillWait(): string | null {
    if (this.queue.refillsPausedUntil) return 'дневной лимит затрат исчерпан, продолжу после 00:00 UTC';
    const busy = this.runner.busyText();
    if (busy) return busy;
    try {
      this.services.pipeline.lockBrowser('queue').release();
      return null;
    } catch (error) {
      return error instanceof BrowserBusyError ? error.message : null;
    }
  }

  private async currentItem(item: WaitingItem): Promise<WaitingItem | null> {
    if (item.kind === 'refill') {
      return (await this.services.applications.awaitingRefill(this.owner.id)).some((job) => job.jobId === item.jobId) ? item : null;
    }
    const { schedules } = this.services;
    const schedule = await schedules.find(this.owner, item.scheduleId);
    const planned = schedule && schedules.nextRun(schedule, new Date(item.plannedAt.getTime() - 1))?.getTime() === item.plannedAt.getTime();
    return planned ? { ...item, options: schedule.options } : null;
  }

  private startWaiting(item: WaitingItem): void {
    if (item.kind === 'refill') this.fillAgain(item, 'после ответа', false, item);
    else this.background(item.task, 'schedule', item.options, item.scheduleId);
  }

  /** Waits for the tasks started from commands and schedules (tests and shutdown). */
  async settled(): Promise<void> {
    while (this.tasks.size) await Promise.all([...this.tasks]);
  }

  /** Fills the «/» menu in Telegram; a failure only warns: the commands still work typed by hand. */
  async registerCommands(): Promise<void> {
    try {
      await this.telegram.setMyCommands(menuCommands);
    } catch (error) {
      this.runtime.out.warn(`Telegram: меню команд не обновлено: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Long polling until the signal aborts; a failed request waits and tries again. */
  async poll(signal: AbortSignal, pause: (ms: number, signal: AbortSignal) => Promise<void>): Promise<void> {
    while (!signal.aborted) {
      try {
        const updates = await this.telegram.getUpdates(this.offset, { timeoutSeconds: 50, signal });
        for (const update of updates) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (signal.aborted) return;
        this.runtime.out.warn(`Telegram: ${error instanceof Error ? error.message : error}`);
        await pause(5_000, signal).catch(() => undefined);
      }
    }
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const { chatId } = this.settings;
    if (update.message) {
      // Anyone else gets silence: not even an error message.
      if (update.message.chat.id !== chatId || !update.message.text) return;
      const { date } = update.message;
      if (date !== undefined && this.runtime.now().getTime() / 1000 - date > (this.settings.staleAfterSeconds ?? 600)) return;
      const command = parseCommand(update.message.text);
      const repliedTo = update.message.reply_to_message?.message_id;
      if (!command && repliedTo !== undefined) {
        const text = update.message.text;
        // An error was already answered by guard, so it counts as handled.
        let handled = true;
        await this.guard(async () => { handled = await this.replyToQuestion(repliedTo, text); });
        if (handled) return;
      }
      if (!command) { await this.say('Не понял. Список команд: /help'); return; }
      await this.guard(() => this.command(command));
      return;
    }
    const query = update.callback_query;
    if (query) {
      if (query.message?.chat.id !== chatId) return;
      await this.guard(() => this.callback(query.id, query.message!.message_id, query.data), query.id);
    }
  }

  private async command(command: BotCommand): Promise<void> {
    const { schedules, jobs, searches, answers } = this.services;
    switch (command.kind) {
      case 'help': return this.say(helpText);
      case 'invalid': return this.say(escapeHtml(command.message));
      case 'status': {
        const summary = await jobs.summary(this.owner);
        const waiting = this.queue.waiting.map(waitingLabel);
        const queue = waiting.length ? `\n\n<b>В очереди</b>: ${escapeHtml(waiting.join('; '))}` : '';
        return this.say(statusText({
          ...summary, current: this.runner.progressText(), runs: await schedules.recentRuns(this.owner, 5),
          schedules: await schedules.list(this.owner), timezone: this.settings.timezone,
          ...(this.services.linkedin ? { linkedin: linkedinStatusLine(this.services.linkedin.latest(), this.settings.timezone) } : {}),
        }) + queue);
      }
      case 'run': {
        const options = taskOptions(command.task, command.options);
        const busy = this.runner.busyText();
        if (busy) {
          const outcome = await this.runner.run(command.task, 'manual', options);
          return this.say(await this.report(outcome));
        }
        this.background(command.task, 'manual', options, null);
        return this.say(`Запускаю <b>${command.task}</b>. Остановить: /stop`);
      }
      case 'stop': {
        const browser = this.browser;
        const { task, dropped } = await this.stop();
        const queue = dropped.length ? `Снято с очереди: ${escapeHtml(dropped.join('; '))}.` : '';
        if (browser) {
          await this.closeBrowser('stop', browser);
          if (queue) await this.say(queue);
          return;
        }
        const stopped = task ? `Останавливаю <b>${escapeHtml(task)}</b>: дописываю текущую страницу или вакансию…` : 'Сейчас ничего не выполняется.';
        return this.say(queue ? `${stopped}\n${queue}` : stopped);
      }
      case 'schedules': {
        const message = schedulesMessage(await schedules.list(this.owner));
        await this.telegram.sendMessage(this.settings.chatId, message.text, { keyboard: message.keyboard });
        return;
      }
      case 'schedule': {
        const { schedule, created } = await schedules.put(this.owner, { task: command.task, cron: command.cron, options: command.options });
        await this.scheduler.refresh();
        return this.say(scheduleSaved(schedule, created));
      }
      case 'toggle': {
        const schedule = await schedules.setEnabled(this.owner, command.task, command.enabled);
        await this.scheduler.refresh();
        return this.say(`${command.enabled ? 'Включено' : 'Выключено'}: ${scheduleLine(schedule)}`);
      }
      case 'searches': {
        const message = searchesMessage(await searches.list(this.owner));
        await this.telegram.sendMessage(this.settings.chatId, message.text, { keyboard: message.keyboard });
        return;
      }
      case 'addSearch': {
        const search = await searches.create(this.owner, command.search);
        const next = search.source === agentSourceId
          ? 'Собрать через агента, оценить и отправить: /hunt · список: /searches'
          : 'Собрать сейчас: /run collect · сбор и оценка: /run cycle · список: /searches';
        return this.say(`Поиск добавлен: ✅ ${searchLine(search)}\n${next}`);
      }
      case 'queued': {
        const page = await jobs.list(this.owner, { status: 'queued', sort: 'score', limit: 10 });
        return this.say(queuedText(page.items));
      }
      case 'answers': return this.say(answersText(await answers.list(this.owner)));
      case 'pending': {
        const pending = await this.services.applications.pending(this.owner.id);
        if (!pending.ready.length && !pending.questions.length && !pending.manual.length) {
          return this.say('Ничего не ждёт ✅ или подачи вручную, открытых вопросов нет.');
        }
        return this.sendApply(pending);
      }
      case 'login':
        if (!this.linkedin) return this.say('Проверка входа в LinkedIn не подключена.');
        this.linkedin.checkForOwner();
        return;
      case 'answer': {
        const saved = await answers.upsert(this.owner.id, command.question, command.answer, 'telegram');
        return this.say(`Записано в банк ответов:\n• ${escapeHtml(saved.question)}\n  → ${escapeHtml(saved.answer)}`);
      }
    }
  }

  private async callback(id: string, messageId: number, data: string | undefined): Promise<void> {
    const action = parseCallback(data);
    if (!action) { await this.telegram.answerCallbackQuery(id, 'Кнопка устарела.'); return; }
    const { schedules, searches } = this.services;
    if (action.kind === 'application') return this.applicationButton(id, messageId, action.action, action.id);
    if (action.kind === 'linkedin') return this.linkedinButton(id, action.action);
    if (action.kind === 'schedule') {
      if (action.action === 'delete') await schedules.remove(this.owner, action.id);
      else await schedules.setEnabledById(this.owner, action.id, action.action === 'on');
      await this.scheduler.refresh();
      const message = schedulesMessage(await schedules.list(this.owner));
      await this.telegram.editMessageText(this.settings.chatId, messageId, message.text, { keyboard: message.keyboard });
      await this.telegram.answerCallbackQuery(id, action.action === 'delete' ? 'Удалено' : action.action === 'on' ? 'Включено' : 'Выключено');
      return;
    }
    if (action.action === 'delete') await searches.remove(this.owner, action.id);
    else await searches.update(this.owner, action.id, { enabled: action.action === 'on' });
    const message = searchesMessage(await searches.list(this.owner));
    await this.telegram.editMessageText(this.settings.chatId, messageId, message.text, { keyboard: message.keyboard });
    await this.telegram.answerCallbackQuery(id, action.action === 'delete' ? 'Поиск удалён' : action.action === 'on' ? 'Поиск включён' : 'Поиск выключен');
  }

  /** Starts a task without waiting for it, so polling (and /stop) goes on; the report comes at the end. */
  private background(task: PipelineTask, trigger: TaskTrigger, options: TaskOptions, scheduleId: string | null): void {
    const job = this.runReported(task, trigger, options, scheduleId)
      .then(() => undefined, (error: unknown) => this.runtime.out.warn(`${task}: ${error instanceof Error ? error.message : error}`));
    this.track(job);
  }

  /**
   * Runs a task on this bot's runner and sends its report (and the ✅ / question messages of apply) to Telegram
   * as after /run. A failed message only warns: the outcome is still returned (the Job-Tracker poller sends it on).
   */
  async runReported(task: PipelineTask, trigger: TaskTrigger, options: TaskOptions, scheduleId: string | null = null): Promise<TaskOutcome> {
    const outcome = await this.runner.run(task, trigger, options, scheduleId);
    try {
      if (shouldReport(outcome, this.settings.reportPolicy)) await this.say(await this.report(outcome));
      if (outcome.apply) await this.sendApply(outcome.apply);
    } catch (error) {
      this.runtime.out.warn(`${task}: отчёт в Telegram не отправлен: ${error instanceof Error ? error.message : error}`);
    }
    return outcome;
  }

  // ── Applying ──

  /**
   * One message per form waiting for ✅ and per job to apply to by hand (with buttons), and per question
   * (its id is kept for the reply).
   */
  private async sendApply({ ready, questions, manual, submitted = [] }: ApplyMessages): Promise<void> {
    for (const sent of submitted) {
      await this.telegram.sendMessage(this.settings.chatId, submittedMessage(sent));
      if (!sent.screenshots.length) continue;
      const caption = `${escapeHtml(sent.application.jobTitle)} — ${escapeHtml(sent.application.company)}`;
      // The text already went out: a failed upload is only a warning.
      await this.telegram.sendPhotos(this.settings.chatId, sent.screenshots, caption).catch((error: unknown) => {
        this.runtime.out.warn(`скриншоты: ${error instanceof Error ? error.message : error}`);
        return this.say(escapeHtml(`Скриншоты не отправились: ${error instanceof Error ? error.message : error}`));
      });
    }
    for (const message of [...ready.map(readyMessage), ...manual.map(manualMessage)]) {
      await this.telegram.sendMessage(this.settings.chatId, message.text, { keyboard: message.keyboard });
    }
    for (const question of questions) {
      const messageId = await this.telegram.sendMessage(this.settings.chatId, questionMessage(question));
      await this.services.applications.setQuestionMessage(this.owner.id, question.id, String(messageId));
    }
  }

  /**
   * ✅ sends the form in the background (one task at a time; an external form is filled again first);
   * ❌ skips the job at once; «✅ подал сам» marks a `manual` job applied and Job-Tracker at once.
   */
  private async applicationButton(callbackId: string, messageId: number, action: ApplicationAction, applicationId: string): Promise<void> {
    const { applications } = this.services;
    if (action === 'openBrowser') return this.openBrowser(callbackId, applicationId, () => this.attemptTarget(applicationId));
    if (action === 'accountReady') return this.accountReady(callbackId, applicationId);
    if (action === 'closeBrowser') return this.closeBrowserButton(callbackId);
    if (action === 'reject') {
      const rejected = await applications.reject(this.owner.id, applicationId);
      await this.telegram.editMessageText(this.settings.chatId, messageId,
        `❌ Отклонено: ${escapeHtml(rejected.jobTitle)} — ${escapeHtml(rejected.company)}`);
      await this.telegram.answerCallbackQuery(callbackId, 'Отклонено');
      return;
    }
    if (action === 'appliedByHand') {
      const report = await applications.markManualApplied(this.owner.id, applicationId);
      await this.telegram.editMessageText(this.settings.chatId, messageId,
        `🖐 Подано вручную: ${escapeHtml(report.application.jobTitle)} — ${escapeHtml(report.application.company)}`);
      await this.telegram.answerCallbackQuery(callbackId, 'Отмечено');
      await this.say(submitResultText(report));
      return;
    }
    const busy = this.runner.busyText();
    if (busy) { await this.telegram.answerCallbackQuery(callbackId, `${busy}. Нажмите позже.`.slice(0, 190)); return; }
    // The attempt tells whether ✅ resumes Easy Apply or fills an external form again (minutes).
    const attempt = (await applications.pending(this.owner.id)).ready.find((item) => item.id === applicationId) ?? null;
    const job = attempt ? `${escapeHtml(attempt.jobTitle)} — ${escapeHtml(attempt.company)}` : '';
    if (attempt?.kind === 'external') {
      await this.telegram.answerCallbackQuery(callbackId, 'Заполняю заново и отправляю…');
      await this.telegram.editMessageText(this.settings.chatId, messageId,
        `⏳ Заполняю заново и отправляю: ${job}. Это пара минут, ход — /status; итог придёт сообщением.`);
    } else {
      await this.telegram.answerCallbackQuery(callbackId, 'Отправляю…');
      await this.telegram.editMessageText(this.settings.chatId, messageId, `⏳ Отправляю заявку${job ? `: ${job}` : ''}…`);
    }
    const run = (async () => {
      try {
        const run = await this.runner.exclusive(submitLabel(attempt), (signal) => applications.submit(this.owner.id, applicationId, signal));
        if (!run) { await this.say('Не отправлено: бот занят другой задачей. Повторите: /pending'); return; }
        await this.say(submitResultText(run.result));
      } catch (error) {
        const known = error instanceof ApplicationError || error instanceof BrowserBusyError;
        const message = error instanceof Error ? error.message : String(error);
        if (!known) this.runtime.out.warn(`submit: ${message}`);
        await this.say(escapeHtml(`Не отправлено: ${message}`));
      }
    })().catch((error: unknown) => this.runtime.out.warn(`submit: ${error instanceof Error ? error.message : error}`));
    const tracked = run.finally(() => { this.tasks.delete(tracked); });
    this.tasks.add(tracked);
  }

  /** A reply to a question message answers it; false when the replied message is not an open question. */
  private async replyToQuestion(messageId: number, text: string): Promise<boolean> {
    const { applications } = this.services;
    const question = await applications.findQuestionByMessage(this.owner.id, String(messageId));
    if (!question || question.status !== 'open') return false;
    const report = await applications.answerQuestion(this.owner.id, question.id, text, 'telegram');
    const wait = report.requeued ? this.refillWait() : null;
    // Queued before the reply: a failed message does not lose the refill.
    if (report.requeued) this.refill(question);
    const tail = !report.requeued
      ? `Осталось вопросов по этой вакансии: ${report.remaining}.`
      : wait
        ? `Все вопросы по вакансии закрыты: она в очереди (${escapeHtml(wait)}), заполню форму заново сам, как только освобожусь.`
        : 'Все вопросы по вакансии закрыты: заполняю форму заново по черновику и вашему ответу, итог придёт сообщением.';
    await this.say(`Записано в банк ответов:\n• ${escapeHtml(question.text)}\n  → ${escapeHtml(report.question.answer ?? text)}\n${tail}`);
    return true;
  }

  /**
   * A refill from the waiting queue. The daily budget or a busy browser puts it back to wait (null for the latter),
   * before the runner gets free, so the next refill does not run into the same limit.
   */
  private async fillWaiting(item: RefillItem, signal: AbortSignal): Promise<FillReport | null> {
    const { applications } = this.services;
    try {
      const report = await applications.fillNext(this.owner.id, { jobId: item.jobId, signal });
      if (report.stopped === 'budget' && !report.lines.length && !signal.aborted) this.queue.postponeRefills(item);
      return report;
    } catch (error) {
      if (error instanceof BrowserBusyError && !signal.aborted && this.queue.retry(item)) return null;
      throw error;
    } finally {
      // Cut short by the shutdown: the next start of the bot fills it.
      if (this.queue.stopping) await applications.restoreRefill(this.owner.id, item.jobId);
      // Stopped by the owner, maybe before the form was opened: it does not start by itself again.
      else if (signal.aborted) await applications.dropRefill(this.owner.id, item.jobId);
    }
  }

  /**
   * One job filled again in the background (`apply --job`), under the "one task at a time" rule; the report and
   * the ✅ / question messages follow as after /run apply. `accountReady` — the owner has just signed in on its site;
   * `waiting` — the queue's item when it is a refill after the owner's answers.
   */
  private fillAgain(job: RefillJob, why: string, accountReady: boolean, waiting: RefillItem | null = null): void {
    const { applications } = this.services;
    const label = `apply: ${job.jobTitle} — ${job.company} (${why})`;
    const run = (async () => {
      try {
        const run = await this.runner.exclusive(label, (signal) => (waiting
          ? this.fillWaiting(waiting, signal)
          : applications.fillNext(this.owner.id, { jobId: job.jobId, signal, ...(accountReady ? { accountReady } : {}) })));
        if (!run) {
          await this.say(accountReady
            ? 'Бот занят другой задачей: нажмите «✅ Аккаунт готов» ещё раз позже (/pending).'
            : 'Бот занят другой задачей: вакансия в очереди, её заполнит следующий /run apply.');
          return;
        }
        if (!run.result) return;
        const lines = applyReportLines(run.result);
        if (waiting && this.queue.refillsPausedUntil && run.result.stopped === 'budget') {
          lines.push(`${job.jobTitle} — ${job.company}: форма ждёт, заполню после 00:00 UTC, когда лимит обновится.`);
        }
        await this.say(`<b>apply</b> ${escapeHtml(why)}\n${lines.map(escapeHtml).join('\n')}`);
        await this.sendApply({ ready: run.result.ready, questions: run.result.questions, manual: run.result.manual, submitted: run.result.submitted });
      } catch (error) {
        const known = error instanceof ApplicationError || error instanceof BrowserBusyError;
        const message = error instanceof Error ? error.message : String(error);
        if (!known) this.runtime.out.warn(`apply ${why}: ${message}`);
        await this.say(escapeHtml(accountReady
          ? `Не заполнено: ${message}. Повторить — «✅ Аккаунт готов» или /pending.`
          : `Не заполнено заново: ${message}. Вакансия в очереди, её возьмёт /run apply.`));
      }
    })().catch((error: unknown) => this.runtime.out.warn(`apply ${why}: ${error instanceof Error ? error.message : error}`));
    this.track(run);
  }

  private track(work: Promise<void>): void {
    const tracked = work.finally(() => { this.tasks.delete(tracked); });
    this.tasks.add(tracked);
  }

  // ── LinkedIn login ──

  /** Buttons of the login messages: sign in through the remote browser, check again, return the lost jobs. */
  private async linkedinButton(callbackId: string, action: LinkedinAction): Promise<void> {
    if (action === 'closeBrowser') return this.closeBrowserButton(callbackId);
    if (!this.linkedin) { await this.telegram.answerCallbackQuery(callbackId, 'Проверка входа в LinkedIn не подключена.'); return; }
    if (action === 'requeue') {
      await this.telegram.answerCallbackQuery(callbackId, 'Возвращаю…');
      this.linkedin.requeueForOwner();
      return;
    }
    if (action === 'openBrowser') {
      return this.openBrowser(callbackId, linkedinBrowserKey, async () => ({
        url: linkedinLoginUrl, message: (link) => linkedinBrowserMessage(link, remoteBrowserIdleMinutes),
      }));
    }
    // The slot the browser frees is for the check, not for what waits in the queue.
    const resume = this.queue.pause();
    try { await this.checkSignedIn(callbackId, this.linkedin); } finally { resume(); }
  }

  private async checkSignedIn(callbackId: string, linkedin: LinkedinWatch): Promise<void> {
    if (this.browser && !await this.closeForReady(callbackId, linkedinBrowserKey)) return;
    const busy = this.runner.busyText();
    if (busy) { await this.telegram.answerCallbackQuery(callbackId, `${busy}. Нажмите позже.`.slice(0, 190)); return; }
    await this.telegram.answerCallbackQuery(callbackId, 'Проверяю…');
    linkedin.checkForOwner();
  }

  // ── Remote browser ──

  /**
   * «🖥 Открыть браузер» on a `manual` job or for the LinkedIn login: the runner's slot and the browser lock are
   * taken for the whole session (no task, schedule or CLI run touches the browser meanwhile), the page of `find`
   * opens in the agent's Chromium with phone emulation, and the owner gets it as a Mini App. `find` answers a
   * string when there is nothing to open any more.
   */
  private async openBrowser(callbackId: string, key: string, find: () => Promise<BrowserTarget | string>): Promise<void> {
    const port = this.services.remoteBrowser;
    if (!port) { await this.telegram.answerCallbackQuery(callbackId, 'Браузер не настроен: REMOTE_BROWSER_PUBLIC_URL в .env.'); return; }
    if (this.browser) {
      await this.telegram.answerCallbackQuery(callbackId, `Браузер уже открыт: ${this.browser.label}. Закрыть — «✖️ Закрыть» или /stop.`.slice(0, 190));
      return;
    }
    const busy = this.runner.busyText();
    if (busy) { await this.telegram.answerCallbackQuery(callbackId, `${busy}. Нажмите позже.`.slice(0, 190)); return; }
    const target = await find();
    if (typeof target === 'string') { await this.telegram.answerCallbackQuery(callbackId, target); return; }
    const { url } = target;
    const label = browserLabel(url);
    const hold = this.runner.hold(label);
    if (!hold) { await this.telegram.answerCallbackQuery(callbackId, `${this.runner.busyText() ?? 'занято'}. Нажмите позже.`.slice(0, 190)); return; }
    let lock: BrowserLock;
    try {
      lock = this.services.pipeline.lockBrowser('browser');
    } catch (error) {
      hold.release();
      if (!(error instanceof BrowserBusyError)) throw error;
      const { holder } = error;
      await this.telegram.answerCallbackQuery(callbackId,
        `занято: браузер — ${holder.task} (pid ${holder.pid}), запущено ${minutesAgo(holder.startedAt, this.runtime.now())} мин назад`.slice(0, 190));
      return;
    }
    await this.telegram.answerCallbackQuery(callbackId, 'Открываю браузер…');
    const browser: OpenBrowser = { key, label, session: null, lock, release: hold.release, closing: null };
    this.browser = browser;
    // /stop and shutdown abort the slot: the session closes like «✖️ Закрыть».
    hold.signal.addEventListener('abort', () => { this.track(this.closeBrowser('stop', browser)); }, { once: true });
    let session: RemoteBrowserSession;
    try {
      session = await port.open(url, (reason) => { this.track(this.closeBrowser(reason, browser)); });
    } catch (error) {
      await this.closeBrowser('failed', browser);
      const message = error instanceof Error ? error.message : String(error);
      this.runtime.out.warn(`браузер: ${message}`);
      await this.say(escapeHtml(`Браузер не открылся: ${message}`));
      return;
    }
    // Closed while it was opening (/stop): the session goes too.
    if (browser.closing) { await session.close(); return; }
    browser.session = session;
    const message = target.message(session.link);
    await this.telegram.sendMessage(this.settings.chatId, message.text, message.keyboard ? { keyboard: message.keyboard } : {});
  }

  /** The form of a `manual` attempt, for openBrowser. */
  private async attemptTarget(applicationId: string): Promise<BrowserTarget | string> {
    const attempt = (await this.services.applications.pending(this.owner.id)).manual.find((item) => item.id === applicationId);
    if (!attempt) return 'Вакансия уже не ждёт подачи вручную.';
    const url = attempt.applyUrl ?? attempt.url;
    return { url, message: (link) => browserOpenedMessage(applicationId, url, link, remoteBrowserIdleMinutes) };
  }

  private async closeBrowserButton(callbackId: string): Promise<void> {
    if (!this.browser) { await this.telegram.answerCallbackQuery(callbackId, 'Браузер уже закрыт.'); return; }
    await this.telegram.answerCallbackQuery(callbackId, 'Закрываю…');
    await this.closeBrowser('closed');
  }

  /** The owner is done in the browser opened for `key`: closes it. False (and answered) when it is open for something else. */
  private async closeForReady(callbackId: string, key: string): Promise<boolean> {
    if (this.browser && this.browser.key !== key) {
      const whose = this.browser.key === linkedinBrowserKey ? 'для входа в LinkedIn' : `другой вакансии: ${this.browser.label}`;
      await this.telegram.answerCallbackQuery(callbackId, `Открыт браузер ${whose}. Сначала «✖️ Закрыть».`.slice(0, 190));
      return false;
    }
    await this.closeBrowser('ready');
    return true;
  }

  /**
   * Closes the remote browser once: the page stops, the tab and its emulation go, the lock and the runner's slot
   * are released. Every reason but `ready` and `failed` is answered with «Браузер закрыт.».
   */
  private closeBrowser(reason: BrowserCloseReason, browser: OpenBrowser | null = this.browser): Promise<void> {
    if (!browser) return Promise.resolve();
    browser.closing ??= (async () => {
      try {
        await browser.session?.close();
      } catch (error) {
        this.runtime.out.warn(`браузер: не закрылся чисто: ${error instanceof Error ? error.message : error}`);
      } finally {
        browser.lock.release();
        browser.release();
        if (this.browser === browser) this.browser = null;
      }
      if (reason === 'idle' || reason === 'max') {
        await this.say(`Браузер закрыт${reason === 'idle' ? ` (${Math.round(remoteBrowserIdleMinutes)} мин без действий)` : ' (прошёл час)'}.`);
      } else if (reason === 'closed' || reason === 'stop') {
        await this.say('Браузер закрыт.');
      }
    })();
    return browser.closing;
  }

  /** «✅ Аккаунт готов»: the browser closes, and the agent fills this job again, now signed in. */
  private async accountReady(callbackId: string, applicationId: string): Promise<void> {
    // The slot the browser frees is for this job, not for what waits in the queue.
    const resume = this.queue.pause();
    try { await this.fillSignedIn(callbackId, applicationId); } finally { resume(); }
  }

  private async fillSignedIn(callbackId: string, applicationId: string): Promise<void> {
    if (this.browser && !await this.closeForReady(callbackId, applicationId)) return;
    const busy = this.runner.busyText();
    if (busy) { await this.telegram.answerCallbackQuery(callbackId, `${busy}. Нажмите позже.`.slice(0, 190)); return; }
    const attempt = (await this.services.applications.pending(this.owner.id)).manual.find((item) => item.id === applicationId);
    if (!attempt) { await this.telegram.answerCallbackQuery(callbackId, 'Вакансия уже не ждёт подачи вручную.'); return; }
    await this.telegram.answerCallbackQuery(callbackId, 'Запускаю агента…');
    await this.say(`Аккаунт готов — запускаю агента на эту вакансию: ${escapeHtml(attempt.jobTitle)} — ${escapeHtml(attempt.company)}…`);
    this.fillAgain(attempt, 'после «Аккаунт готов»', true);
  }

  private async report(outcome: TaskOutcome): Promise<string> {
    const top = outcome.queued > 0 ? (await this.services.jobs.list(this.owner, { status: 'queued', sort: 'score', limit: 5 })).items : [];
    return reportText(outcome, top);
  }

  private async say(text: string): Promise<void> {
    await this.telegram.sendMessage(this.settings.chatId, text);
  }

  /** A domain error is the user's mistake and is answered; anything else is logged and answered briefly. */
  private async guard(action: () => Promise<void>, callbackId?: string): Promise<void> {
    try {
      await action();
    } catch (error) {
      const known = error instanceof ApplicationError;
      const message = error instanceof Error ? error.message : String(error);
      if (!known) this.runtime.out.warn(`команда: ${message}`);
      try {
        if (callbackId) await this.telegram.answerCallbackQuery(callbackId, message.slice(0, 190));
        else await this.say(escapeHtml(known ? message : `Ошибка: ${message}`));
      } catch (reply) {
        this.runtime.out.warn(`Telegram: ${reply instanceof Error ? reply.message : reply}`);
      }
    }
  }
}
