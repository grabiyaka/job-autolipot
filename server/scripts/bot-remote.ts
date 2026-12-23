import type { Actor } from '../framework/core/actor.js';
import { isPipelineTask, taskOptions } from '../src/schedules/ScheduleService.js';
import type { PipelineTask, TaskOptions } from '../src/schedules/ScheduleService.js';
import { agentSiteLabel, agentSourceId } from '../src/searches/AgentSites.js';
import type { Search, SearchInput, SearchRun, SearchService } from '../src/searches/SearchService.js';
import { huntSearchSnapshotLimit, TrackerError } from '../src/trackers/TrackerTypes.js';
import type {
  AgentQuestionSnapshot, AutopilotCommand, AutopilotCommandClient, AutopilotCommandUpdate, AutopilotHeartbeat, HuntSearchSnapshot, LinkedinSnapshot,
  ScheduleSnapshot,
} from '../src/trackers/TrackerTypes.js';
import { answerQuestions, deleteSchedule, questionSnapshots, scheduleSnapshots, setSchedule, SnapshotFeed } from './bot-remote-page.js';
import type { CommandResult, RemotePage } from './bot-remote-page.js';
import { reportPlainText } from './bot-runtime.js';
import type { TaskOutcome } from './bot-runtime.js';
import type { PipelineOutput } from './pipeline-tasks.js';

/**
 * Commands from the Job-Tracker page (docs/job-tracker-remote.md). The bot polls JT every few seconds with
 * a heartbeat, gets the next queued command and runs it on the same TaskRunner as Telegram: one task at a
 * time, and /stop from either side stops it. No connection comes into the home server.
 */

/** What the poller needs from the bot: its runner and a run that reports to Telegram as after /run. */
export type RemoteRunner = Readonly<{
  /** Runs the task as a manual one; the report goes to Telegram too. Never awaited inside the poll loop. */
  run(task: PipelineTask, options: TaskOptions): Promise<TaskOutcome>;
  /** /stop: the task it aborted (null when idle) and what it took off the waiting queue. */
  stop(): Promise<Readonly<{ task: string | null; dropped: readonly string[] }>>;
  /** The running task and its start; null when idle. */
  active(): Readonly<{ task: string; startedAt: Date }> | null;
  /** Stage and last step of the running task (plain text), as /status shows it. */
  progressText(): string | null;
}>;

/** The owner's saved searches as the page changes them: the agent ones only (`source: agent`). */
export type RemoteSearches = Readonly<{
  owner: Actor;
  service: Pick<SearchService, 'list' | 'create' | 'update' | 'remove' | 'runs'>;
}>;

export type RemoteCommandSettings = Readonly<{
  /** Pause between polls, ms (5 s). */
  intervalMs?: number;
  /** The longest pause after repeated network errors, ms (60 s). */
  maxBackoffMs?: number;
  /** The search snapshot goes to JT at least this often, ms (60 s); also at startup and after every search command. */
  searchesEveryMs?: number;
  /** The same for the questions and the schedules, ms (60 s); a changed snapshot goes with the next poll. */
  snapshotsEveryMs?: number;
  /** Attempts of the final update of a command before it is left to JT (the next bot start fails it). */
  finishAttempts?: number;
}>;

type Pause = (ms: number, signal: AbortSignal) => Promise<void>;

/** JT keeps `detail` up to this length. */
const detailMaxLength = 2000;

/** «Запущено: cycle limit=20 easyApply=true» — the first line of a run command's output. */
export function startedText(task: PipelineTask, options: TaskOptions): string {
  const flags = Object.entries(options).map(([name, value]) => `${name}=${String(value)}`);
  return [`Запущено: ${task}`, ...flags].join(' ');
}

/** The command's task and flags checked again as for /run; the error text goes to JT as the failure. */
export function runRequest(command: AutopilotCommand): { task: PipelineTask; options: TaskOptions } | { error: string } {
  const task = command.task ?? '';
  if (!isPipelineTask(task)) return { error: `Неизвестная задача «${task}».` };
  const raw = command.options ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Флаги задачи должны быть объектом.' };
  try {
    return { task, options: taskOptions(task, raw as Record<string, unknown>) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** A run ends `failed` when it errored or did not start (busy); a stopped run is `done`. */
export const finalStatus = (outcome: TaskOutcome): 'done' | 'failed' =>
  outcome.status === 'error' || outcome.status === 'busy' ? 'failed' : 'done';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One agent search with its latest run, as JT's page shows it. */
export function huntSearchSnapshot(search: Search, lastRun: SearchRun | null): HuntSearchSnapshot {
  return {
    id: search.id,
    site: search.site ?? '',
    siteLabel: agentSiteLabel(search.site),
    keywords: search.keywords,
    location: search.location,
    includeTitle: search.includeTitle,
    excludeTitle: search.excludeTitle,
    enabled: search.enabled,
    lastRun: lastRun
      ? { startedAt: lastRun.startedAt, created: lastRun.created, described: lastRun.described, stopped: lastRun.stopped, error: lastRun.error }
      : null,
  };
}

/** «indeed — node.js (Ireland)» for the command's output. */
const searchName = (search: Pick<Search, 'site' | 'keywords' | 'location'>): string =>
  `${agentSiteLabel(search.site)} — ${search.keywords}${search.location ? ` (${search.location})` : ''}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] | null =>
  value === undefined || value === null ? [] : Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : null;

/** `searchAdd` payload → the same input as `/search @site …`; the site, keywords and words are checked by SearchService. */
export function searchAddInput(payload: unknown): SearchInput | { error: string } {
  if (!isRecord(payload)) return { error: 'Нет данных поиска.' };
  const { site, keywords, location } = payload;
  const includeTitle = stringList(payload.includeTitle);
  const excludeTitle = stringList(payload.excludeTitle);
  if (typeof site !== 'string' || !site.trim()) return { error: 'Укажите сайт: indeed, djinni, remoteok, wellfound или https-адрес.' };
  if (typeof keywords !== 'string') return { error: 'Укажите ключевые слова поиска.' };
  if (location !== undefined && location !== null && typeof location !== 'string') return { error: 'Локация — строка.' };
  if (!includeTitle || !excludeTitle) return { error: 'Слова в названии — список строк.' };
  return { source: agentSourceId, site, keywords, location: location ?? null, includeTitle, excludeTitle };
}

/** `searchToggle` / `searchDelete` payload: the search id and, for a toggle, the new state. */
function searchTarget(payload: unknown, toggle: boolean): { searchId: string; enabled: boolean } | { error: string } {
  if (!isRecord(payload) || typeof payload.searchId !== 'string' || !payload.searchId) return { error: 'Не указан поиск (searchId).' };
  if (toggle && typeof payload.enabled !== 'boolean') return { error: 'enabled — да или нет.' };
  return { searchId: payload.searchId, enabled: payload.enabled === true };
}

export class TrackerCommandPoller {
  private startup = true;
  private runs = new Set<Promise<void>>();
  private disabled = false;
  /** When the search snapshot last reached JT; null — not yet, or a search command changed it since. */
  private searchesSentAt: number | null = null;
  private readonly questions: SnapshotFeed<AgentQuestionSnapshot[]>;
  private readonly schedules: SnapshotFeed<ScheduleSnapshot[]>;

  constructor(
    private readonly client: AutopilotCommandClient,
    private readonly runner: RemoteRunner,
    private readonly searches: RemoteSearches,
    private readonly page: RemotePage,
    private readonly runtime: Readonly<{ out: PipelineOutput; pause: Pause; now: () => Date }>,
    private readonly settings: RemoteCommandSettings = {},
  ) {
    const every = settings.snapshotsEveryMs ?? 60_000;
    this.questions = new SnapshotFeed(() => questionSnapshots(page), every);
    this.schedules = new SnapshotFeed(() => scheduleSnapshots(page), every);
  }

  /** True after 401/403: the token lacks `ai:autopilot`, polling stopped for this process. */
  get off(): boolean {
    return this.disabled;
  }

  /** Waits for the runs started from JT and their final updates (tests and shutdown). */
  async settled(): Promise<void> {
    while (this.runs.size) await Promise.all([...this.runs]);
  }

  /** Polls until the signal aborts. A network error doubles the pause up to the limit; 401/403 stops polling. */
  async poll(signal: AbortSignal): Promise<void> {
    const interval = this.settings.intervalMs ?? 5_000;
    const maxBackoff = this.settings.maxBackoffMs ?? 60_000;
    let delay = interval;
    let failing = false;
    while (!signal.aborted) {
      try {
        const again = await this.pollOnce(signal);
        if (failing) this.runtime.out.line('Job-Tracker: связь восстановлена, команды со страницы снова принимаются.');
        failing = false;
        delay = interval;
        // After a command that changed a snapshot the new one goes at once.
        if (again) continue;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TrackerError && error.kind === 'unauthorized') {
          this.disabled = true;
          this.runtime.out.warn(`Job-Tracker: команды со страницы выключены — ${error.message} `
            + 'Нужен токен со scope ai:autopilot (docs/job-tracker-remote.md), затем перезапуск бота.');
          return;
        }
        // One line per streak of failures, not one every few seconds.
        if (!failing) this.runtime.out.warn(`Job-Tracker: команды со страницы недоступны — ${message(error)} Повторяю с паузой до ${Math.round(maxBackoff / 1000)} с.`);
        failing = true;
        delay = Math.min(delay * 2, maxBackoff);
      }
      await this.runtime.pause(delay, signal).catch(() => undefined);
    }
  }

  /**
   * One heartbeat; a command that came with it is handled (a run is started, not awaited).
   * True when the command changed searches, questions or schedules: the caller polls again at once with the new snapshot.
   */
  async pollOnce(signal?: AbortSignal): Promise<boolean> {
    const heartbeat = await this.heartbeat();
    const command = await this.client.poll(heartbeat, signal);
    // JT has seen the startup flag and the snapshot only once the request went through.
    this.startup = false;
    const now = this.runtime.now();
    if (heartbeat.searches) this.searchesSentAt = now.getTime();
    if (heartbeat.questions) this.questions.delivered([...heartbeat.questions], now);
    if (heartbeat.schedules) this.schedules.delivered([...heartbeat.schedules], now);
    if (!command) return false;
    switch (command.kind) {
      case 'searchAdd':
      case 'searchToggle':
      case 'searchDelete':
        await this.searchCommand(command);
        this.searchesSentAt = null;
        return true;
      case 'answerQuestions':
        await this.pageCommand(command, () => answerQuestions(this.page, command.payload));
        return true;
      case 'scheduleSet':
        await this.pageCommand(command, () => setSchedule(this.page, command.payload));
        return true;
      case 'scheduleDelete':
        await this.pageCommand(command, () => deleteSchedule(this.page, command.payload));
        return true;
      case 'run':
      case 'stop':
        await this.handle(command);
        return false;
      default:
        // A newer Job-Tracker may know more kinds than this bot.
        await this.finish((command as AutopilotCommand).id, {
          status: 'failed', appendOutput: `Команда «${String((command as AutopilotCommand).kind)}» не поддерживается: обновите job-autopilot.`,
        });
        return false;
    }
  }

  /** Questions and schedules: at once, even while a task runs; both snapshots go with the next poll, changed or not. */
  private async pageCommand(command: AutopilotCommand, action: () => Promise<CommandResult>): Promise<void> {
    let result: CommandResult;
    try {
      result = await action();
    } catch (error) {
      result = { status: 'failed', appendOutput: message(error) };
    }
    this.questions.renew();
    this.schedules.renew();
    await this.finish(command.id, result);
  }

  private async heartbeat(): Promise<AutopilotHeartbeat> {
    const active = this.runner.active();
    const detail = active ? this.runner.progressText() : null;
    const searches = this.searchesDue() ? await this.searchSnapshot() : null;
    const questions = await this.snapshot('вопросов', this.questions);
    const schedules = await this.snapshot('расписаний', this.schedules);
    const linkedin = this.linkedin();
    return {
      startup: this.startup,
      runningTask: active?.task ?? null,
      runningSince: active?.startedAt.toISOString() ?? null,
      detail: detail && detail.length > detailMaxLength ? `${detail.slice(0, detailMaxLength - 1)}…` : detail,
      ...(searches ? { searches } : {}),
      ...(questions ? { questions } : {}),
      ...(schedules ? { schedules } : {}),
      ...(linkedin ? { linkedin } : {}),
    };
  }

  /** The feed's value when it is due; null (nothing this time) also when the database fails. */
  private async snapshot<T>(name: string, feed: SnapshotFeed<T>): Promise<T | null> {
    try {
      return await feed.due(this.runtime.now());
    } catch (error) {
      this.runtime.out.warn(`Job-Tracker: снимок ${name} не собран — ${message(error)}`);
      return null;
    }
  }

  private linkedin(): LinkedinSnapshot | null {
    try {
      return this.page.linkedin?.() ?? null;
    } catch (error) {
      this.runtime.out.warn(`Job-Tracker: статус LinkedIn не получен — ${message(error)}`);
      return null;
    }
  }

  private searchesDue(): boolean {
    if (this.startup || this.searchesSentAt === null) return true;
    return this.runtime.now().getTime() - this.searchesSentAt >= (this.settings.searchesEveryMs ?? 60_000);
  }

  /** The owner's agent searches with their latest runs; null (no snapshot this time) when the database fails. */
  private async searchSnapshot(): Promise<HuntSearchSnapshot[] | null> {
    const { owner, service } = this.searches;
    try {
      const agent = (await service.list(owner)).filter((search) => search.source === agentSourceId).slice(0, huntSearchSnapshotLimit);
      const snapshot: HuntSearchSnapshot[] = [];
      for (const search of agent) snapshot.push(huntSearchSnapshot(search, (await service.runs(owner, search.id, 1))[0] ?? null));
      return snapshot;
    } catch (error) {
      this.runtime.out.warn(`Job-Tracker: снимок поисков не собран — ${message(error)}`);
      return null;
    }
  }

  /**
   * searchAdd / searchToggle / searchDelete run at once, even while a task runs: they only touch the database.
   * Only agent searches are changed from the page; LinkedIn searches stay in Telegram.
   */
  private async searchCommand(command: AutopilotCommand): Promise<void> {
    const { owner, service } = this.searches;
    try {
      if (command.kind === 'searchAdd') {
        const input = searchAddInput(command.payload);
        if ('error' in input) { await this.finish(command.id, { status: 'failed', appendOutput: input.error }); return; }
        const search = await service.create(owner, input);
        await this.finish(command.id, { status: 'done', appendOutput: `Поиск добавлен: ${searchName(search)}` });
        return;
      }
      const target = searchTarget(command.payload, command.kind === 'searchToggle');
      if ('error' in target) { await this.finish(command.id, { status: 'failed', appendOutput: target.error }); return; }
      const search = (await service.list(owner)).find((candidate) => candidate.id === target.searchId);
      if (!search) { await this.finish(command.id, { status: 'failed', appendOutput: 'Поиск не найден.' }); return; }
      if (search.source !== agentSourceId) {
        await this.finish(command.id, { status: 'failed', appendOutput: 'Со страницы меняются только поиски через агента; этот — в Telegram (/searches).' });
        return;
      }
      if (command.kind === 'searchDelete') {
        await service.remove(owner, search.id);
        await this.finish(command.id, { status: 'done', appendOutput: `Поиск удалён: ${searchName(search)}` });
        return;
      }
      await service.update(owner, search.id, { enabled: target.enabled });
      await this.finish(command.id, { status: 'done', appendOutput: `Поиск ${target.enabled ? 'включён' : 'выключен'}: ${searchName(search)}` });
    } catch (error) {
      await this.finish(command.id, { status: 'failed', appendOutput: message(error) });
    }
  }

  private async handle(command: AutopilotCommand): Promise<void> {
    if (command.kind === 'stop') {
      const { task, dropped } = await this.runner.stop();
      const queue = dropped.length ? `\nСнято с очереди: ${dropped.join('; ')}` : '';
      await this.finish(command.id, { status: 'done', appendOutput: `${task ? `Остановлено: ${task}` : 'Ничего не запущено'}${queue}` });
      return;
    }
    const request = runRequest(command);
    if ('error' in request) {
      await this.finish(command.id, { status: 'failed', appendOutput: request.error });
      return;
    }
    await this.update(command.id, { appendOutput: startedText(request.task, request.options) });
    // Not awaited: the loop keeps polling, so a stop from the page still gets through.
    const run = this.runner.run(request.task, request.options).then(
      (outcome) => this.finish(command.id, { status: finalStatus(outcome), appendOutput: reportPlainText(outcome) }),
      (error: unknown) => this.finish(command.id, { status: 'failed', appendOutput: `ошибка: ${message(error)}` }),
    );
    const tracked = run.finally(() => { this.runs.delete(tracked); });
    this.runs.add(tracked);
  }

  /** An update that may fail: the run goes on anyway, only a warning is left. */
  private async update(commandId: string, update: AutopilotCommandUpdate): Promise<void> {
    try {
      await this.client.update(commandId, update);
    } catch (error) {
      this.runtime.out.warn(`Job-Tracker: команда ${commandId} не обновлена — ${message(error)}`);
    }
  }

  /**
   * The final update is retried on outages (a never-finished command would hang as `running` until the next
   * bot start). A refusal (404/409: the command is gone or already finished) is not retried.
   */
  private async finish(commandId: string, update: AutopilotCommandUpdate): Promise<void> {
    const attempts = this.settings.finishAttempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.client.update(commandId, update);
        return;
      } catch (error) {
        const retriable = error instanceof TrackerError && (error.kind === 'unavailable' || error.kind === 'rate_limited');
        if (!retriable || attempt >= attempts) {
          this.runtime.out.warn(`Job-Tracker: итог команды ${commandId} не отправлен — ${message(error)}`);
          return;
        }
        await this.runtime.pause((this.settings.intervalMs ?? 5_000) * attempt, new AbortController().signal).catch(() => undefined);
      }
    }
  }
}
