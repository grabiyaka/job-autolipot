import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAutopilotCommandClient } from '../plugins/job-tracker.js';
import { TrackerCommandPoller, startedText } from '../scripts/bot-remote.js';
import type { RemoteRunner, RemoteSearches } from '../scripts/bot-remote.js';
import { ApplicationError } from '../framework/core/errors.js';
import { searchFields } from '../src/searches/SearchRules.js';
import type { Search, SearchRun } from '../src/searches/SearchService.js';
import { reportPlainText } from '../scripts/bot-runtime.js';
import type { TaskOutcome } from '../scripts/bot-runtime.js';
import { cronCalendar } from '../plugins/cron.js';
import type { RemotePage } from '../scripts/bot-remote-page.js';
import type { AwaitedQuestion } from '../src/applications/ApplicationTypes.js';
import { taskOptions } from '../src/schedules/ScheduleService.js';
import type { PipelineTask, ScheduleView, TaskOptions } from '../src/schedules/ScheduleService.js';
import { TrackerError } from '../src/trackers/TrackerTypes.js';
import type { AutopilotCommand, AutopilotCommandClient, AutopilotCommandUpdate, AutopilotHeartbeat, LinkedinSnapshot } from '../src/trackers/TrackerTypes.js';

const command = (overrides: Partial<AutopilotCommand> = {}): AutopilotCommand => ({
  id: 'c1', kind: 'run', task: 'cycle', options: {}, payload: {}, status: 'running', output: '',
  createdAt: '2026-12-18T10:00:00.000Z', claimedAt: '2026-12-18T10:00:01.000Z', finishedAt: null, ...overrides,
});

const outcome = (overrides: Partial<TaskOutcome> = {}): TaskOutcome => ({
  task: 'cycle', trigger: 'manual', status: 'ok', lines: ['Итог цикла: собрано 3, оценено 3'], queued: 0, problems: false, minutes: 4, ...overrides,
});

/** JT on fakes: each poll takes the next scripted answer (a command, null, or an error to throw). */
function fakeClient(script: (AutopilotCommand | null | Error)[] = []) {
  const heartbeats: AutopilotHeartbeat[] = [];
  const updates: { id: string; update: AutopilotCommandUpdate }[] = [];
  const failUpdates: Error[] = [];
  const client: AutopilotCommandClient = {
    async poll(heartbeat) {
      heartbeats.push(heartbeat);
      const next = script.shift() ?? null;
      if (next instanceof Error) throw next;
      return next;
    },
    async update(id, update) {
      const failure = failUpdates.shift();
      if (failure) throw failure;
      updates.push({ id, update });
    },
  };
  return { client, heartbeats, updates, failUpdates, script };
}

/** The bot's runner on fakes: a run waits until the test finishes it. */
function fakeRunner() {
  const runs: { task: PipelineTask; options: TaskOptions; finish(outcome: TaskOutcome): void; fail(error: Error): void }[] = [];
  let active: { task: string; startedAt: Date } | null = null;
  const stops: number[] = [];
  const dropped: string[] = [];
  const runner: RemoteRunner = {
    run: (task, options) => new Promise<TaskOutcome>((resolve, reject) => {
      active = { task, startedAt: new Date('2026-12-18T10:00:02.000Z') };
      runs.push({
        task, options,
        finish: (result) => { active = null; resolve(result); },
        fail: (error) => { active = null; reject(error); },
      });
    }),
    stop: async () => { stops.push(1); return { task: active?.task ?? null, dropped }; },
    active: () => active,
    progressText: () => (active ? `${active.task}: скоринг 12/40` : null),
  };
  return { runner, runs, stops, dropped, setActive: (value: typeof active) => { active = value; } };
}

function fakeOutput() {
  const lines: string[] = [];
  const warnings: string[] = [];
  return { out: { line: (text: string) => { lines.push(text); }, warn: (text: string) => { warnings.push(text); }, step: () => undefined }, lines, warnings };
}

const search = (overrides: Partial<Search> = {}): Search => ({
  id: 's1', source: 'agent', site: 'indeed', keywords: 'node.js', location: 'Ireland', includeTitle: ['node'], excludeTitle: ['java'],
  easyApplyOnly: false, enabled: true, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...overrides,
});

const searchRun = (overrides: Partial<SearchRun> = {}): SearchRun => ({
  id: 'r1', pages: 2, seen: 10, fresh: 4, filtered: 1, created: 3, duplicates: 0, invalid: 0, described: 3, costMicros: 300_000,
  stopped: 'end', error: null, startedAt: '2026-12-17T09:00:00.000Z', finishedAt: '2026-12-17T09:05:00.000Z', ...overrides,
});

/** The owner's searches in memory; create checks the fields with the same rules as SearchService (no source modules). */
function fakeSearches(initial: Search[] = []) {
  const items = [...initial];
  const runs = new Map<string, SearchRun[]>();
  let next = 1;
  const notFound = () => new ApplicationError('SEARCH_NOT_FOUND', 'Поиск не найден.', 404);
  const service: RemoteSearches['service'] = {
    list: async () => [...items],
    create: async (_actor, input) => {
      const created = search({ ...searchFields(input, []), id: `new${next++}`, enabled: input.enabled ?? true });
      items.push(created);
      return created;
    },
    update: async (_actor, id, change) => {
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) throw notFound();
      items[index] = { ...items[index]!, enabled: change.enabled ?? items[index]!.enabled };
      return items[index]!;
    },
    remove: async (_actor, id) => {
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) throw notFound();
      items.splice(index, 1);
    },
    runs: async (_actor, id, limit = 20) => (runs.get(id) ?? []).slice(0, limit),
  };
  return { searches: { owner: { id: 'u1', role: 'user' }, service } satisfies RemoteSearches, items, runs };
}

const question = (overrides: Partial<AwaitedQuestion> = {}): AwaitedQuestion => ({
  id: 'q1', applicationId: 'app1', jobId: 'j1', trackerJobId: 'jt1', jobTitle: 'Node Dev', company: 'Acme',
  applyUrl: 'https://boards.greenhouse.io/acme/1', text: 'Years of Node?', answer: null, status: 'open', telegramMessageId: '7',
  createdAt: '2026-12-18T09:00:00.000Z', answeredAt: null, ...overrides,
});

/** The page's questions and schedules in memory; the schedule rules are the real ones. */
function fakePage() {
  const questions: AwaitedQuestion[] = [];
  const schedules: ScheduleView[] = [];
  const answered: { id: string; answer: string }[] = [];
  const failures = new Map<string, Error>();
  const refills: string[] = [];
  const state = { wait: null as string | null, replans: 0, linkedin: null as LinkedinSnapshot | null };
  const page: RemotePage = {
    owner: { id: 'u1', role: 'user' },
    applications: {
      awaitedQuestions: async (_owner, limit) => questions.slice(0, limit),
      answerQuestion: async (_owner, id, answer) => {
        const failure = failures.get(id);
        if (failure) throw failure;
        const index = questions.findIndex((item) => item.id === id);
        if (index < 0) throw new ApplicationError('QUESTION_NOT_FOUND', 'Вопрос не найден.', 404);
        const [closed] = questions.splice(index, 1);
        answered.push({ id, answer });
        const remaining = questions.filter((item) => item.applicationId === closed!.applicationId).length;
        return { question: { ...closed!, answer, status: 'answered' }, remaining, requeued: remaining === 0 };
      },
    },
    refill: { start: (job) => { refills.push(job.jobId); }, waitText: () => state.wait },
    schedules: {
      list: async () => [...schedules],
      find: async (_actor, id) => schedules.find((item) => item.id === id) ?? null,
      put: async (_actor, input) => {
        const problem = cronCalendar.check(input.cron, input.timezone ?? 'Europe/Dublin');
        if (problem) throw new ApplicationError('INVALID_CRON', problem, 400);
        const task = input.task as PipelineTask;
        const old = schedules.findIndex((item) => item.task === task);
        const schedule: ScheduleView = {
          id: `sch-${task}`, task, cron: input.cron, timezone: input.timezone ?? 'Europe/Dublin', enabled: input.enabled ?? false,
          options: taskOptions(task, input.options ?? {}), nextRunAt: input.enabled ? '2026-12-19T09:00:00.000Z' : null,
          lastRunAt: null, lastStatus: null, lastSummary: null, createdAt: '', updatedAt: '',
        };
        if (old >= 0) schedules[old] = schedule; else schedules.push(schedule);
        return { schedule, created: old < 0 };
      },
      remove: async (_actor, id) => { schedules.splice(schedules.findIndex((item) => item.id === id), 1); },
    },
    replan: async () => { state.replans++; },
    linkedin: () => state.linkedin,
  };
  return { page, questions, schedules, answered, failures, refills, state };
}

function setup(script: (AutopilotCommand | null | Error)[] = [], initialSearches: Search[] = []) {
  const jt = fakeClient(script);
  const runner = fakeRunner();
  const output = fakeOutput();
  const pauses: number[] = [];
  const clock = { now: new Date('2026-12-18T10:00:00.000Z') };
  const store = fakeSearches(initialSearches);
  const remote = fakePage();
  const poller = new TrackerCommandPoller(jt.client, runner.runner, store.searches, remote.page, {
    out: output.out, pause: async (ms) => { pauses.push(ms); }, now: () => clock.now,
  });
  return { jt, runner, output, pauses, poller, clock, store, remote };
}

describe('Job-Tracker command poller on fakes', () => {
  it('starts a run without waiting for it, then sends the outcome as done', async () => {
    const { jt, runner, poller } = setup([command({ options: { limit: 20, easyApply: true } })]);
    await poller.pollOnce();

    expect(runner.runs).toHaveLength(1);
    expect(runner.runs[0]).toMatchObject({ task: 'cycle', options: { limit: 20, easyApply: true } });
    expect(jt.updates).toEqual([{ id: 'c1', update: { appendOutput: 'Запущено: cycle limit=20 easyApply=true' } }]);

    const result = outcome({ queued: 2 });
    runner.runs[0]!.finish(result);
    await poller.settled();
    expect(jt.updates[1]).toEqual({ id: 'c1', update: { status: 'done', appendOutput: reportPlainText(result) } });
    expect(reportPlainText(result)).toBe('✅ cycle вручную, 4 мин\nИтог цикла: собрано 3, оценено 3\nНовых в queued: 2.');
    expect(jt.updates[1]!.update.appendOutput).not.toMatch(/<\/?b>/);
  });

  it('keeps polling while a run goes on: a stop from the page stops it', async () => {
    const { jt, runner, poller } = setup([command(), command({ id: 'c2', kind: 'stop', task: null })]);
    await poller.pollOnce();
    await poller.pollOnce();
    expect(runner.stops).toHaveLength(1);
    expect(jt.updates.at(-1)).toEqual({ id: 'c2', update: { status: 'done', appendOutput: 'Остановлено: cycle' } });

    runner.runs[0]!.finish(outcome({ status: 'aborted', lines: ['остановлено по /stop'] }));
    await poller.settled();
    expect(jt.updates.at(-1)).toMatchObject({ id: 'c1', update: { status: 'done' } });
  });

  it('a stop with nothing running says so', async () => {
    const { jt, runner, poller } = setup([command({ kind: 'stop', task: null })]);
    await poller.pollOnce();
    expect(runner.stops).toHaveLength(1);
    expect(jt.updates).toEqual([{ id: 'c1', update: { status: 'done', appendOutput: 'Ничего не запущено' } }]);
  });

  it.each([
    ['error', outcome({ status: 'error', lines: ['ошибка: Ollama недоступна'], problems: true })],
    ['busy', outcome({ status: 'busy', lines: ['занято: hunt, запущено 3 мин назад'], minutes: 0, problems: true })],
  ])('an %s outcome ends the command as failed', async (_status, result) => {
    const { jt, runner, poller } = setup([command()]);
    await poller.pollOnce();
    runner.runs[0]!.finish(result);
    await poller.settled();
    expect(jt.updates.at(-1)).toEqual({ id: 'c1', update: { status: 'failed', appendOutput: reportPlainText(result) } });
  });

  it('a run that throws ends as failed with the error', async () => {
    const { jt, runner, poller } = setup([command()]);
    await poller.pollOnce();
    runner.runs[0]!.fail(new Error('база недоступна'));
    await poller.settled();
    expect(jt.updates.at(-1)).toEqual({ id: 'c1', update: { status: 'failed', appendOutput: 'ошибка: база недоступна' } });
  });

  it.each([
    [{ limit: 0 }, 'cycle', 'limit — целое число от 1 до 10000.'],
    [{ limit: 51 }, 'hunt', 'limit — целое число от 1 до 50.'],
    [{ skipCollect: true }, 'score', 'Флаг «skipCollect» не относится к задаче score.'],
    [{ verbose: true }, 'cycle', 'Неизвестный флаг «verbose».'],
    [['limit'], 'cycle', 'Флаги задачи должны быть объектом.'],
    [{}, 'deploy', 'Неизвестная задача «deploy».'],
  ])('invalid flags %j for %s fail at once without a run', async (options, task, error) => {
    const { jt, runner, poller } = setup([command({ task, options })]);
    await poller.pollOnce();
    expect(runner.runs).toHaveLength(0);
    expect(jt.updates).toEqual([{ id: 'c1', update: { status: 'failed', appendOutput: error } }]);
  });

  it('sends startup only on the first poll and the runner state with each heartbeat', async () => {
    const { jt, runner, poller } = setup();
    await poller.pollOnce();
    runner.setActive({ task: 'cycle', startedAt: new Date('2026-12-18T10:00:02.000Z') });
    await poller.pollOnce();
    expect(jt.heartbeats).toEqual([
      { startup: true, runningTask: null, runningSince: null, detail: null, searches: [], questions: [], schedules: [] },
      { startup: false, runningTask: 'cycle', runningSince: '2026-12-18T10:00:02.000Z', detail: 'cycle: скоринг 12/40' },
    ]);
  });

  it('keeps startup until a poll gets through', async () => {
    const { jt, poller } = setup([new TrackerError('unavailable', 'Job-Tracker недоступен на POST /api/ai/autopilot/poll.')]);
    await expect(poller.pollOnce()).rejects.toThrow(TrackerError);
    await poller.pollOnce();
    expect(jt.heartbeats.map((heartbeat) => heartbeat.startup)).toEqual([true, true]);
  });

  it('403 turns polling off with one warning', async () => {
    const { jt, output, poller } = setup([new TrackerError('unauthorized', 'Job-Tracker отклонил токен (HTTP 403) на POST /api/ai/autopilot/poll.', 403)]);
    await poller.poll(new AbortController().signal);
    expect(jt.heartbeats).toHaveLength(1);
    expect(poller.off).toBe(true);
    expect(output.warnings).toHaveLength(1);
    expect(output.warnings[0]).toContain('ai:autopilot');
  });

  it('backs off on network errors up to 60 s, warns once per streak and returns to 5 s', async () => {
    const down = () => new TrackerError('unavailable', 'Job-Tracker недоступен на POST /api/ai/autopilot/poll.');
    const { jt, output, pauses, poller } = setup([down(), down(), down(), down(), down(), null]);
    const shutdown = new AbortController();
    const original = jt.client.poll.bind(jt.client);
    jt.client.poll = async (heartbeat, signal) => {
      if (jt.heartbeats.length === 5) shutdown.abort();
      return original(heartbeat, signal);
    };
    await poller.poll(shutdown.signal);
    expect(pauses).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 5_000]);
    expect(output.warnings).toHaveLength(1);
    expect(output.lines).toEqual(['Job-Tracker: связь восстановлена, команды со страницы снова принимаются.']);
    expect(poller.off).toBe(false);
  });

  it('retries the final update on an outage, not on a refusal', async () => {
    const { jt, runner, output, poller } = setup([command(), command({ id: 'c2' })]);
    await poller.pollOnce();
    jt.failUpdates.push(new TrackerError('unavailable', 'Job-Tracker недоступен.'));
    runner.runs[0]!.finish(outcome());
    await poller.settled();
    expect(jt.updates.at(-1)).toMatchObject({ id: 'c1', update: { status: 'done' } });

    await poller.pollOnce();
    jt.failUpdates.push(new TrackerError('rejected', 'Job-Tracker отклонил запрос (HTTP 409).', 409));
    runner.runs[1]!.finish(outcome());
    await poller.settled();
    expect(jt.updates.filter((entry) => entry.id === 'c2')).toHaveLength(1);
    expect(output.warnings.at(-1)).toContain('итог команды c2 не отправлен');
  });

  it('sends the agent searches with their last run at startup, then not before 60 s', async () => {
    const { jt, poller, clock, store } = setup([], [
      search(), search({ id: 's2', source: 'linkedin', site: null }),
      search({ id: 's3', site: 'https://jobs.example.ie/search', keywords: 'typescript', location: null, includeTitle: [], excludeTitle: [], enabled: false }),
    ]);
    store.runs.set('s1', [searchRun(), searchRun({ id: 'r0', startedAt: '2026-12-16T09:00:00.000Z' })]);
    await poller.pollOnce();
    expect(jt.heartbeats[0]!.searches).toEqual([
      { id: 's1', site: 'indeed', siteLabel: 'indeed', keywords: 'node.js', location: 'Ireland', includeTitle: ['node'], excludeTitle: ['java'], enabled: true,
        lastRun: { startedAt: '2026-12-17T09:00:00.000Z', created: 3, described: 3, stopped: 'end', error: null } },
      { id: 's3', site: 'https://jobs.example.ie/search', siteLabel: 'jobs.example.ie', keywords: 'typescript', location: null, includeTitle: [], excludeTitle: [], enabled: false, lastRun: null },
    ]);

    clock.now = new Date('2026-12-18T10:00:59.000Z');
    await poller.pollOnce();
    expect(jt.heartbeats[1]).not.toHaveProperty('searches');
    clock.now = new Date('2026-12-18T10:01:00.000Z');
    await poller.pollOnce();
    expect(jt.heartbeats[2]!.searches).toHaveLength(2);
  });

  it('keeps the snapshot due when the poll that carried it failed', async () => {
    const { jt, poller } = setup([new TrackerError('unavailable', 'Job-Tracker недоступен.')]);
    await expect(poller.pollOnce()).rejects.toThrow(TrackerError);
    await poller.pollOnce();
    expect(jt.heartbeats.map((heartbeat) => 'searches' in heartbeat)).toEqual([true, true]);
  });

  it('adds an agent search even while a task runs, and sends the new snapshot at once', async () => {
    const add = command({ kind: 'searchAdd', task: null, payload: { site: 'djinni', keywords: 'node.js', location: 'Remote', includeTitle: ['Node'], excludeTitle: [] } });
    const { jt, runner, poller, store } = setup([null, add]);
    runner.setActive({ task: 'cycle', startedAt: new Date('2026-12-18T09:59:00.000Z') });
    await poller.pollOnce();
    await expect(poller.pollOnce()).resolves.toBe(true);
    expect(runner.runs).toHaveLength(0);
    expect(store.items).toMatchObject([{ source: 'agent', site: 'djinni', keywords: 'node.js', location: 'Remote', includeTitle: ['node'] }]);
    expect(jt.updates).toEqual([{ id: 'c1', update: { status: 'done', appendOutput: 'Поиск добавлен: djinni — node.js (Remote)' } }]);
    await poller.pollOnce();
    expect(jt.heartbeats[2]!.searches).toMatchObject([{ site: 'djinni', siteLabel: 'djinni', lastRun: null }]);
  });

  it('polls again without a pause after a search command', async () => {
    const shutdown = new AbortController();
    const { jt, pauses, poller } = setup([command({ kind: 'searchDelete', task: null, payload: { searchId: 's1' } })], [search()]);
    const original = jt.client.poll.bind(jt.client);
    jt.client.poll = async (heartbeat, signal) => {
      if (jt.heartbeats.length === 1) shutdown.abort();
      return original(heartbeat, signal);
    };
    await poller.poll(shutdown.signal);
    expect(jt.heartbeats).toHaveLength(2);
    expect(jt.heartbeats[1]!.searches).toEqual([]);
    expect(pauses).toEqual([5_000]);
  });

  it.each([
    [{ site: 'ftp://jobs.example', keywords: 'node' }, 'Сайт'],
    [{ site: 'indeed', keywords: '   ' }, 'Укажите ключевые слова поиска.'],
    [{ site: '', keywords: 'node' }, 'Укажите сайт'],
    [{ site: 'indeed', keywords: 'node', includeTitle: [1] }, 'Слова в названии — список строк.'],
  ])('refuses a bad search %j with failed', async (payload, error) => {
    const { jt, store, poller } = setup([command({ kind: 'searchAdd', task: null, payload })]);
    await poller.pollOnce();
    expect(store.items).toHaveLength(0);
    expect(jt.updates).toHaveLength(1);
    expect(jt.updates[0]!.update.status).toBe('failed');
    expect(jt.updates[0]!.update.appendOutput).toContain(error);
  });

  it('switches an agent search off and on, and deletes it', async () => {
    const { jt, store, poller } = setup([
      command({ id: 'c1', kind: 'searchToggle', task: null, payload: { searchId: 's1', enabled: false } }),
      command({ id: 'c2', kind: 'searchToggle', task: null, payload: { searchId: 's1', enabled: true } }),
      command({ id: 'c3', kind: 'searchDelete', task: null, payload: { searchId: 's1' } }),
    ], [search()]);
    await poller.pollOnce();
    expect(store.items[0]!.enabled).toBe(false);
    await poller.pollOnce();
    expect(store.items[0]!.enabled).toBe(true);
    await poller.pollOnce();
    expect(store.items).toHaveLength(0);
    expect(jt.updates.map((entry) => entry.update)).toEqual([
      { status: 'done', appendOutput: 'Поиск выключен: indeed — node.js (Ireland)' },
      { status: 'done', appendOutput: 'Поиск включён: indeed — node.js (Ireland)' },
      { status: 'done', appendOutput: 'Поиск удалён: indeed — node.js (Ireland)' },
    ]);
  });

  it('does not touch a LinkedIn search or a missing one', async () => {
    const linkedin = search({ id: 's2', source: 'linkedin', site: null });
    const { jt, store, poller } = setup([
      command({ id: 'c1', kind: 'searchToggle', task: null, payload: { searchId: 's2', enabled: false } }),
      command({ id: 'c2', kind: 'searchDelete', task: null, payload: { searchId: 's2' } }),
      command({ id: 'c3', kind: 'searchDelete', task: null, payload: { searchId: 'gone' } }),
      command({ id: 'c4', kind: 'searchToggle', task: null, payload: { searchId: 's2' } }),
    ], [linkedin]);
    for (let i = 0; i < 4; i++) await poller.pollOnce();
    expect(store.items).toEqual([linkedin]);
    expect(jt.updates.map((entry) => entry.update.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(jt.updates[0]!.update.appendOutput).toContain('только поиски через агента');
    expect(jt.updates[2]!.update.appendOutput).toBe('Поиск не найден.');
    expect(jt.updates[3]!.update.appendOutput).toBe('enabled — да или нет.');
  });

  it('a stop names what it took off the queue', async () => {
    const { jt, runner, poller } = setup([command({ kind: 'stop', task: null })]);
    runner.setActive({ task: 'cycle', startedAt: new Date('2026-12-18T10:00:02.000Z') });
    runner.dropped.push('форма Node Dev — Acme', 'hunt по расписанию');
    await poller.pollOnce();
    expect(jt.updates[0]!.update.appendOutput).toBe('Остановлено: cycle\nСнято с очереди: форма Node Dev — Acme; hunt по расписанию');
  });

  it('sends questions and schedules at startup, with the first poll after a change, and every 60 s', async () => {
    const { jt, poller, clock, remote } = setup();
    remote.questions.push(question());
    await remote.page.schedules.put(remote.page.owner, { task: 'cycle', cron: '0 9 * * *', enabled: true, options: { limit: 5 } });
    await poller.pollOnce();
    expect(jt.heartbeats[0]!.questions).toEqual([{
      id: 'q1', applicationId: 'app1', jobId: 'j1', trackerJobId: 'jt1', jobTitle: 'Node Dev', company: 'Acme',
      applyUrl: 'https://boards.greenhouse.io/acme/1', text: 'Years of Node?', createdAt: '2026-12-18T09:00:00.000Z',
    }]);
    expect(jt.heartbeats[0]!.schedules).toEqual([{
      id: 'sch-cycle', task: 'cycle', cron: '0 9 * * *', timezone: 'Europe/Dublin', enabled: true, options: { limit: 5 },
      nextRunAt: '2026-12-19T09:00:00.000Z', lastRunAt: null, lastStatus: null, lastSummary: null,
    }]);

    await poller.pollOnce();
    expect(jt.heartbeats[1]).not.toHaveProperty('questions');
    expect(jt.heartbeats[1]).not.toHaveProperty('schedules');

    // Answered in Telegram: no notification is needed, the next poll sees it.
    remote.questions.length = 0;
    await poller.pollOnce();
    expect(jt.heartbeats[2]!.questions).toEqual([]);
    expect(jt.heartbeats[2]).not.toHaveProperty('schedules');

    clock.now = new Date('2026-12-18T10:01:00.000Z');
    await poller.pollOnce();
    expect(jt.heartbeats[3]).toMatchObject({ questions: [], schedules: [{ id: 'sch-cycle' }] });
  });

  it('keeps a changed snapshot due when its poll failed, and goes on without one that cannot be read', async () => {
    const { jt, poller, remote, output } = setup([new TrackerError('unavailable', 'Job-Tracker недоступен.')]);
    await expect(poller.pollOnce()).rejects.toThrow(TrackerError);
    Object.assign(remote.page.schedules, { list: async () => { throw new Error('database is locked'); } });
    await poller.pollOnce();
    expect(jt.heartbeats[1]).toHaveProperty('questions', []);
    expect(jt.heartbeats[1]).not.toHaveProperty('schedules');
    expect(output.warnings.at(-1)).toContain('снимок расписаний не собран');
  });

  it('sends the LinkedIn login when the provider has one', async () => {
    const { jt, poller, remote } = setup();
    await poller.pollOnce();
    remote.state.linkedin = { status: 'signed_out', checkedAt: '2026-12-18T09:55:00.000Z' };
    await poller.pollOnce();
    expect(jt.heartbeats[0]).not.toHaveProperty('linkedin');
    expect(jt.heartbeats[1]!.linkedin).toEqual({ status: 'signed_out', checkedAt: '2026-12-18T09:55:00.000Z' });
  });

  it('answers questions while a task runs, refills the finished job once and polls again with fresh snapshots', async () => {
    const answers = [{ questionId: 'q1', answer: 'secret-one' }, { questionId: 'q2', answer: 'secret-two' }];
    const { jt, runner, poller, remote, output } = setup([null, command({ kind: 'answerQuestions', task: null, payload: { answers } })]);
    remote.questions.push(question(), question({ id: 'q2', text: 'Notice?' }), question({ id: 'q3', applicationId: 'app2', jobId: 'j2' }));
    await poller.pollOnce();
    runner.setActive({ task: 'cycle', startedAt: new Date('2026-12-18T09:59:00.000Z') });
    remote.state.wait = 'занято: cycle, запущено 1 мин назад';
    await expect(poller.pollOnce()).resolves.toBe(true);
    expect(remote.answered).toEqual([{ id: 'q1', answer: 'secret-one' }, { id: 'q2', answer: 'secret-two' }]);
    expect(remote.refills).toEqual(['j1']);
    expect(jt.updates).toEqual([{ id: 'c1', update: { status: 'done', appendOutput:
      'Записано ответов: 2 из 2.\nNode Dev — Acme: все вопросы закрыты, форма в очереди (занято: cycle, запущено 1 мин назад). Итог придёт в Telegram.' } }]);
    expect(JSON.stringify([jt.updates, output])).not.toContain('secret');
    await poller.pollOnce();
    expect(jt.heartbeats[2]).toMatchObject({ questions: [{ id: 'q3' }], schedules: [] });
  });

  it('reports unknown and failed questions without failing the valid ones and without the answer text', async () => {
    const answers = ['q1', 'gone', 'broken'].map((questionId) => ({ questionId, answer: 'secret' }));
    const { jt, poller, remote, output } = setup([command({ kind: 'answerQuestions', task: null, payload: { answers } })]);
    remote.questions.push(question(), question({ id: 'q2' }), question({ id: 'broken', applicationId: 'app2' }));
    remote.failures.set('broken', new Error('Invalid prisma.answer.upsert() invocation: { answer: "secret" }'));
    await poller.pollOnce();
    expect(remote.refills).toEqual([]);
    const { status, appendOutput } = jt.updates[0]!.update;
    expect(status).toBe('done');
    expect(appendOutput).toBe('Записано ответов: 1 из 3.\nNode Dev — Acme: осталось вопросов 1.\nВопрос gone: Вопрос не найден.\n'
      + 'Вопрос broken: внутренняя ошибка бота, ответ не записан.');
    expect(JSON.stringify(output)).not.toContain('secret');
  });

  it.each([
    [{ answers: [{ questionId: 'gone', answer: 'x' }] }, 'Вопрос gone: Вопрос не найден.'],
    [{ answers: [] }, 'Нет ответов'],
    [{ answers: [{ questionId: 'q1' }] }, 'Нет ответов'],
    [null, 'Нет ответов'],
  ])('answerQuestions %j with nothing accepted ends as failed', async (payload, error) => {
    const { jt, poller, remote } = setup([command({ kind: 'answerQuestions', task: null, payload })]);
    remote.questions.push(question());
    await poller.pollOnce();
    expect(jt.updates[0]!.update).toMatchObject({ status: 'failed', appendOutput: expect.stringContaining(error) });
    expect(remote.answered).toEqual([]);
  });

  it('sets and deletes a schedule, planning the timer again each time', async () => {
    const { jt, poller, remote } = setup([
      command({ id: 'c1', kind: 'scheduleSet', task: null, payload: { task: 'cycle', cron: '0 9 * * *', enabled: true, options: { limit: 5 } } }),
      command({ id: 'c2', kind: 'scheduleSet', task: null, payload: { task: 'cycle', cron: '0 10 * * *', timezone: 'Europe/Kyiv', enabled: false } }),
      command({ id: 'c3', kind: 'scheduleDelete', task: null, payload: { scheduleId: 'sch-cycle' } }),
    ]);
    await expect(poller.pollOnce()).resolves.toBe(true);
    expect(remote.schedules).toMatchObject([{ cron: '0 9 * * *', enabled: true, options: { limit: 5 } }]);
    await poller.pollOnce();
    expect(remote.schedules).toMatchObject([{ cron: '0 10 * * *', timezone: 'Europe/Kyiv', enabled: false, options: {} }]);
    await poller.pollOnce();
    expect(remote.schedules).toEqual([]);
    expect(remote.state.replans).toBe(3);
    expect(jt.updates.map((entry) => entry.update)).toEqual([
      { status: 'done', appendOutput: 'Расписание создано: cycle 0 9 * * * (Europe/Dublin), включено, следующий запуск 2026-12-19T09:00:00.000Z.' },
      { status: 'done', appendOutput: 'Расписание заменено: cycle 0 10 * * * (Europe/Kyiv), выключено.' },
      { status: 'done', appendOutput: 'Расписание удалено: cycle 0 10 * * *.' },
    ]);
  });

  it.each([
    ['scheduleSet', { task: 'cycle', cron: '0 25 * * *', enabled: true }, 'Неверное выражение cron'],
    ['scheduleSet', { task: 'score', cron: '0 9 * * *', enabled: true, options: { easyApply: true } }, 'не относится к задаче score'],
    ['scheduleSet', { task: 'cycle', cron: '0 9 * * *' }, 'enabled — да или нет.'],
    ['scheduleSet', null, 'Нет данных расписания.'],
    ['scheduleDelete', { scheduleId: 'gone' }, 'Расписание не найдено.'],
    ['scheduleDelete', {}, 'Не указано расписание'],
  ] as const)('%s %j ends as failed with the reason', async (kind, payload, error) => {
    const { jt, poller, remote } = setup([command({ kind, task: null, payload })]);
    await poller.pollOnce();
    expect(jt.updates).toHaveLength(1);
    expect(jt.updates[0]!.update).toMatchObject({ status: 'failed', appendOutput: expect.stringContaining(error) });
    expect(remote.schedules).toEqual([]);
  });

  it('an unknown command kind ends as failed and polling goes on', async () => {
    const { jt, runner, poller } = setup([command({ kind: 'selfDestruct' as never, task: null }), command({ id: 'c2' })]);
    await poller.pollOnce();
    expect(jt.updates).toEqual([{ id: 'c1', update: { status: 'failed', appendOutput: 'Команда «selfDestruct» не поддерживается: обновите job-autopilot.' } }]);
    await poller.pollOnce();
    expect(runner.runs).toHaveLength(1);
  });

  it('formats the start line from the checked flags', () => {
    expect(startedText('collect', {})).toBe('Запущено: collect');
    expect(startedText('cycle', { limit: 20 })).toBe('Запущено: cycle limit=20');
  });
});

describe('Autopilot client against a fake JT server', () => {
  const token = 'jt_test-secret-token-never-in-errors';
  type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
  let server: Server;
  let baseUrl: string;
  let handler: (request: Seen, response: ServerResponse) => void;
  const seen: Seen[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      request.on('end', () => {
        const entry = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body };
        seen.push(entry);
        handler(entry, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  const client = () => createAutopilotCommandClient({ baseUrl, token, timeoutMs: 2_000 });
  const json = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

  it('polls with the heartbeat and the bearer token, and patches a command', async () => {
    handler = (request, response) => {
      if (request.url === '/api/ai/autopilot/poll') json(response, 200, { command: command({ options: { limit: 20 } }) });
      else json(response, 200, command({ status: 'done' }));
    };
    const heartbeat = { startup: true, runningTask: null, runningSince: null, detail: null, searches: [] };
    await expect(client().poll(heartbeat)).resolves.toMatchObject({ id: 'c1', kind: 'run', task: 'cycle', options: { limit: 20 } });
    await client().update('c/1', { status: 'done', appendOutput: 'готово' });

    expect(seen.at(-2)).toMatchObject({ method: 'POST', url: '/api/ai/autopilot/poll' });
    expect(JSON.parse(seen.at(-2)!.body)).toEqual(heartbeat);
    expect(seen.at(-2)!.headers.authorization).toBe(`Bearer ${token}`);
    expect(seen.at(-1)).toMatchObject({ method: 'PATCH', url: '/api/ai/autopilot/commands/c%2F1' });
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ status: 'done', appendOutput: 'готово' });
  });

  it('reads an empty queue as null', async () => {
    handler = (_request, response) => json(response, 200, { command: null });
    await expect(client().poll({ startup: false, runningTask: null, runningSince: null, detail: null })).resolves.toBeNull();
  });

  it('turns 403 into an unauthorized TrackerError without the token', async () => {
    handler = (_request, response) => json(response, 403, { error: { code: 'FORBIDDEN', message: 'missing scope ai:autopilot' } });
    const error = await client().poll({ startup: true, runningTask: null, runningSince: null, detail: null }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as TrackerError).kind).toBe('unauthorized');
    expect((error as TrackerError).status).toBe(403);
    expect((error as TrackerError).message).not.toContain(token);
  });

  it('turns 409 on update into a rejected TrackerError', async () => {
    handler = (_request, response) => json(response, 409, { error: { code: 'CONFLICT' } });
    await expect(client().update('c1', { status: 'done' })).rejects.toMatchObject({ kind: 'rejected', status: 409 });
  });
});
