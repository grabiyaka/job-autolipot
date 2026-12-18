import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAutopilotCommandClient } from '../plugins/job-tracker.js';
import { TrackerCommandPoller, startedText } from '../scripts/bot-remote.js';
import type { RemoteRunner } from '../scripts/bot-remote.js';
import { reportPlainText } from '../scripts/bot-runtime.js';
import type { TaskOutcome } from '../scripts/bot-runtime.js';
import type { PipelineTask, TaskOptions } from '../src/schedules/ScheduleService.js';
import { TrackerError } from '../src/trackers/TrackerTypes.js';
import type { AutopilotCommand, AutopilotCommandClient, AutopilotCommandUpdate, AutopilotHeartbeat } from '../src/trackers/TrackerTypes.js';

const command = (overrides: Partial<AutopilotCommand> = {}): AutopilotCommand => ({
  id: 'c1', kind: 'run', task: 'cycle', options: {}, status: 'running', output: '',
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

function setup(script: (AutopilotCommand | null | Error)[] = []) {
  const jt = fakeClient(script);
  const runner = fakeRunner();
  const output = fakeOutput();
  const pauses: number[] = [];
  const poller = new TrackerCommandPoller(jt.client, runner.runner, {
    out: output.out, pause: async (ms) => { pauses.push(ms); },
  });
  return { jt, runner, output, pauses, poller };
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
      { startup: true, runningTask: null, runningSince: null, detail: null },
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
    const heartbeat = { startup: true, runningTask: null, runningSince: null, detail: null };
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
