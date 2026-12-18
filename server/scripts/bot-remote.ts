import { isPipelineTask, taskOptions } from '../src/schedules/ScheduleService.js';
import type { PipelineTask, TaskOptions } from '../src/schedules/ScheduleService.js';
import { TrackerError } from '../src/trackers/TrackerTypes.js';
import type { AutopilotCommand, AutopilotCommandClient, AutopilotCommandUpdate, AutopilotHeartbeat } from '../src/trackers/TrackerTypes.js';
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
  stop(): string | null;
  /** The running task and its start; null when idle. */
  active(): Readonly<{ task: string; startedAt: Date }> | null;
  /** Stage and last step of the running task (plain text), as /status shows it. */
  progressText(): string | null;
}>;

export type RemoteCommandSettings = Readonly<{
  /** Pause between polls, ms (5 s). */
  intervalMs?: number;
  /** The longest pause after repeated network errors, ms (60 s). */
  maxBackoffMs?: number;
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

export class TrackerCommandPoller {
  private startup = true;
  private runs = new Set<Promise<void>>();
  private disabled = false;

  constructor(
    private readonly client: AutopilotCommandClient,
    private readonly runner: RemoteRunner,
    private readonly runtime: Readonly<{ out: PipelineOutput; pause: Pause }>,
    private readonly settings: RemoteCommandSettings = {},
  ) {}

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
        await this.pollOnce(signal);
        if (failing) this.runtime.out.line('Job-Tracker: связь восстановлена, команды со страницы снова принимаются.');
        failing = false;
        delay = interval;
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

  /** One heartbeat; a command that came with it is handled (a run is started, not awaited). */
  async pollOnce(signal?: AbortSignal): Promise<void> {
    const command = await this.client.poll(this.heartbeat(), signal);
    // JT has seen the startup flag only once the request went through.
    this.startup = false;
    if (command) await this.handle(command);
  }

  private heartbeat(): AutopilotHeartbeat {
    const active = this.runner.active();
    const detail = active ? this.runner.progressText() : null;
    return {
      startup: this.startup,
      runningTask: active?.task ?? null,
      runningSince: active?.startedAt.toISOString() ?? null,
      detail: detail && detail.length > detailMaxLength ? `${detail.slice(0, detailMaxLength - 1)}…` : detail,
    };
  }

  private async handle(command: AutopilotCommand): Promise<void> {
    if (command.kind === 'stop') {
      const task = this.runner.stop();
      await this.finish(command.id, { status: 'done', appendOutput: task ? `Остановлено: ${task}` : 'Ничего не запущено' });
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
