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
import type { PipelineTask, TaskOptions } from '../src/schedules/ScheduleService.js';
import { TrackerError } from '../src/trackers/TrackerTypes.js';
import type { AutopilotCommand, AutopilotCommandClient, AutopilotCommandUpdate, AutopilotHeartbeat } from '../src/trackers/TrackerTypes.js';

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
  const runner: RemoteRunner = {
    run: (task, options) => new Promise<TaskOutcome>((resolve, reject) => {
      active = { task, startedAt: new Date('2026-12-18T10:00:02.000Z') };
      runs.push({
        task, options,
        finish: (result) => { active = null; resolve(result); },
        fail: (error) => { active = null; reject(error); },
      });
    }),
    stop: () => { stops.push(1); return active?.task ?? null; },
    active: () => active,
    progressText: () => (active ? `${active.task}: скоринг 12/40` : null),
  };
  return { runner, runs, stops, setActive: (value: typeof active) => { active = value; } };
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

function setup(script: (AutopilotCommand | null | Error)[] = [], initialSearches: Search[] = []) {
  const jt = fakeClient(script);
  const runner = fakeRunner();
  const output = fakeOutput();
  const pauses: number[] = [];
  const clock = { now: new Date('2026-12-18T10:00:00.000Z') };
  const store = fakeSearches(initialSearches);
  const poller = new TrackerCommandPoller(jt.client, runner.runner, store.searches, {
    out: output.out, pause: async (ms) => { pauses.push(ms); }, now: () => clock.now,
  });
  return { jt, runner, output, pauses, poller, clock, store };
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
      { startup: true, runningTask: null, runningSince: null, detail: null, searches: [] },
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
