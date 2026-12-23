import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../generated/prisma/client.js';
import { acquireBrowserLock } from '../plugins/browser-lock.js';
import { cronCalendar } from '../plugins/cron.js';
import { createPrismaClient } from '../plugins/database.js';
import type { TelegramClient } from '../plugins/telegram.js';
import { TelegramBot } from '../scripts/bot-runtime.js';
import type { BotOwner, BotServices, Timer } from '../scripts/bot-runtime.js';
import type { ApplicationApi } from '../src/applications/ApplicationTypes.js';
import { ScheduleRepository } from '../src/schedules/ScheduleRepository.js';
import { ScheduleService } from '../src/schedules/ScheduleService.js';
import { createTestDatabase } from './auth-fixture.js';
import { agentAnswer, agentFailure, createTestApplier, FakeAgent, FakeApplyTracker, linkedinUrl, testApplySettings } from './apply-fixture.js';

/** The waiting queue, restarts and missed runs: the real bot, services and SQLite; Telegram, the agent and collecting are fakes. */

const chatId = 7;
const at = (time: string) => new Date(time);
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

/** All pending timers; the test fires the ones that are due. */
function fakeTimers(now: () => Date) {
  const pending = new Map<number, { callback: () => void; at: number }>();
  let id = 0;
  const timer: Timer = {
    set(callback, ms) { pending.set(++id, { callback, at: now().getTime() + ms }); return id; },
    clear(handle) { pending.delete(handle as number); },
  };
  const fireDue = async () => {
    for (const [key, entry] of [...pending]) {
      if (entry.at > now().getTime() || !pending.delete(key)) continue;
      entry.callback();
    }
    await tick();
  };
  return { timer, pending, fireDue };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

describe('waiting queue of the bot', () => {
  let testDatabase: ReturnType<typeof createTestDatabase>;
  let database: PrismaClient;
  let owner: BotOwner;
  let directory: string;
  let lockPath: string;
  let now: Date;
  let timers: ReturnType<typeof fakeTimers>;
  let texts: string[];
  let log: string[];
  let schedules: ScheduleService;
  let applications: ApplicationApi;
  let tracker: FakeApplyTracker;
  let agent: FakeAgent;
  let started: string[];
  let collectGate: ReturnType<typeof gate> | null;
  let bot: TelegramBot;
  let updateId = 0;

  beforeAll(async () => {
    testDatabase = createTestDatabase();
    database = createPrismaClient(testDatabase.url);
    const user = await database.user.create({ data: { email: 'owner@example.test', name: 'Owner', passwordHash: 'x' } });
    owner = { id: user.id, role: 'user', email: user.email };
    directory = mkdtempSync(path.join(tmpdir(), 'bot-waiting-'));
    lockPath = path.join(directory, 'browser.lock');
  }, 60_000);

  afterAll(async () => {
    await database?.$disconnect();
    testDatabase?.dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  /** A bot process: a second call is a restart on the same database. */
  function startBot(): TelegramBot {
    const telegram: TelegramClient = {
      getUpdates: async () => [],
      sendMessage: async (_chat, text) => { texts.push(text); return texts.length; },
      editMessageText: async () => {},
      answerCallbackQuery: async () => {},
      sendPhotos: async () => {},
      setMyCommands: async () => {},
    };
    timers = fakeTimers(() => now);
    const services: BotServices = {
      jobs: { summary: async () => ({ total: 0, counts: {} as never }), list: async () => ({ items: [], total: 0, page: 1, limit: 5 }) },
      searches: {
        list: async () => [], create: async () => { throw new Error('not used'); }, update: async () => { throw new Error('not used'); }, remove: async () => {},
      },
      answers: { list: async () => [], upsert: async () => { throw new Error('not used'); } },
      schedules, applications,
      pipeline: {
        trackerConfigured: true,
        lockBrowser: (task) => acquireBrowserLock({ task: `bot:${task}`, path: lockPath }),
        openCollector: () => ({
          searches: {
            runSaved: async () => { started.push('collect'); if (collectGate) await collectGate.promise; return []; },
            runAdHoc: async () => { throw new Error('not used'); },
          },
          pingBrowser: async () => ({}), close: async () => {},
        }),
        openHunter: () => { throw new Error('not used'); },
        openScorer: () => ({
          scoring: { scoreFound: async () => { started.push('score'); throw new Error('no model'); } },
          close: async () => {},
        }),
      },
    };
    return new TelegramBot(telegram, owner, services, { chatId, timezone: 'Europe/Dublin', reportPolicy: 'changes' }, {
      now: () => now, timer: timers.timer, out: { line: (text) => { log.push(text); }, warn: (text) => { log.push(text); } },
    });
  }

  beforeEach(async () => {
    await database.taskRun.deleteMany({});
    await database.schedule.deleteMany({});
    await database.job.deleteMany({});
    await database.answer.deleteMany({});
    rmSync(lockPath, { force: true });
    now = at('2026-11-04T10:00:00Z');
    texts = [];
    log = [];
    started = [];
    collectGate = null;
    tracker = new FakeApplyTracker();
    agent = new FakeAgent();
    schedules = new ScheduleService(new ScheduleRepository(database), cronCalendar, { now: () => now }, { timezone: 'Europe/Dublin' });
    applications = createTestApplier(database, { tracker, agent, lockPath, now: () => now }).applications;
    bot = startBot();
  });

  const say = (text: string, replyTo?: number) => bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: 10_000 + updateId, chat: { id: chatId }, date: Math.floor(now.getTime() / 1000), text,
      ...(replyTo ? { reply_to_message: { message_id: replyTo, chat: { id: chatId } } } : {}),
    },
  });

  /** Jobs whose forms stopped on one question each; their question ids in the same order. */
  async function jobsWithQuestions(...names: string[]): Promise<string[]> {
    tracker.toApply = names.map((name, index) => ({ id: `jt-${name}`, url: linkedinUrl(4000000500 + index), title: `Job ${name}`, company: 'Acme', source: 'linkedin' }));
    for (const name of names) agent.steps.push(agentAnswer('needs_input', { questions: [`Question ${name}?`] }));
    const report = await applications.fillNext(owner.id);
    agent.requests = [];
    return report.questions.map((question) => question.id);
  }

  /** An answer from the Job-Tracker page, as bot.ts wires it. */
  async function answer(questionId: string): Promise<void> {
    const report = await applications.answerQuestion(owner.id, questionId, 'yes', 'manual');
    if (report.requeued) bot.refill(report.question);
  }

  const agentStep = (name: string) => () => { started.push(name); return { outcome: 'closed', summary: '', filled: [], questions: [] }; };
  const jobStatus = async (name: string) => (await database.job.findFirstOrThrow({ where: { title: `Job ${name}` } })).status;
  const cliHoldsBrowser = () => writeFileSync(lockPath, JSON.stringify({ task: 'collect', pid: process.pid, startedAt: '2026-11-04T09:50:00.000Z' }));
  async function schedule(task: string, cron: string, edited = '2026-11-01T00:00:00Z', lastRunAt: string | null = null) {
    const { schedule: created } = await schedules.put(owner, { task, cron, enabled: true });
    await database.schedule.update({ where: { id: created.id }, data: { updatedAt: at(edited), lastRunAt: lastRunAt ? at(lastRunAt) : null } });
    return created.id;
  }

  it('refills wait for the running task and go before scheduled runs, each once, in the order they came', async () => {
    const [a, b] = await jobsWithQuestions('a', 'b');
    await schedule('collect', '0 10 * * *');
    await schedule('score', '1 10 * * *');
    collectGate = gate();
    await say('/run collect');
    await tick();
    await bot.scheduler.refresh();
    now = at('2026-11-04T10:01:00Z');
    await timers.fireDue();
    await bot.scheduler.catchUp();
    expect(bot.queue.waiting.map((item) => item.kind === 'schedule' && item.task)).toEqual(['score', 'collect']);

    // One answered on the page, one with a reply in Telegram.
    await answer(a!);
    await applications.setQuestionMessage(owner.id, b!, '555');
    await say('yes', 555);
    expect(texts.at(-1)).toContain('она в очереди (занято: collect');
    bot.refill({ jobId: (await database.job.findFirstOrThrow({ where: { title: 'Job a' } })).id, jobTitle: 'Job a', company: 'Acme' });
    expect(bot.queue.waiting).toHaveLength(4);
    expect(started).toEqual(['collect']);

    agent.steps.push(agentStep('a'), agentStep('b'));
    collectGate.open();
    await bot.settled();
    expect(started).toEqual(['collect', 'a', 'b', 'score', 'collect']);
    expect(texts.filter((text) => text.startsWith('<b>apply</b> после ответа'))).toHaveLength(2);
    expect(bot.queue.waiting).toEqual([]);
    expect((await schedules.recentRuns(owner, 10)).filter((run) => run.status === 'busy')).toEqual([]);
  });

  it('/stop also empties the queue; what it dropped stays off after a restart', async () => {
    const [a] = await jobsWithQuestions('a');
    collectGate = gate();
    await schedule('score', '30 9 * * *');
    await say('/run collect');
    await answer(a!);
    await bot.scheduler.catchUp();
    await tick();
    await say('/stop');
    expect(texts.at(-1)).toMatch(/Останавливаю <b>collect<\/b>[\s\S]*Снято с очереди: форма Job a — Acme; score по расписанию\./);
    collectGate.open();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect(await jobStatus('a')).toBe('queued');

    bot = startBot();
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect(agent.requests).toEqual([]);

    // The next apply run takes the job.
    agent.steps.push(agentStep('a'));
    await say('/run apply');
    await bot.settled();
    expect(started).toEqual(['collect', 'a']);
  });

  it('/stop during a refill does not bring it back, in this process or after a restart', async () => {
    const [a] = await jobsWithQuestions('a');
    const step = agentFailure('прервано', true);
    agent.steps.push(() => { void bot.stop(); return step(); });
    await answer(a!);
    await bot.settled();
    expect(await jobStatus('a')).toBe('queued');
    bot = startBot();
    await bot.resume();
    await bot.settled();
    expect(agent.requests).toHaveLength(1);
  });

  it('a restart fills the jobs answered before it, once; jobs filled since or still with questions are left alone', async () => {
    const [a, b] = await jobsWithQuestions('a', 'b', 'c');
    collectGate = gate();
    await say('/run collect');
    await answer(a!);
    now = at('2026-11-04T10:00:01Z');
    await answer(b!);
    bot.shutdown();
    collectGate.open();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect((await applications.awaitingRefill(owner.id)).map((job) => job.jobTitle)).toEqual(['Job a', 'Job b']);

    bot = startBot();
    agent.steps.push(agentStep('a'), agentStep('b'));
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['collect', 'a', 'b']);
    expect(await jobStatus('c')).toBe('needs_input');

    bot = startBot();
    await bot.resume();
    await bot.settled();
    expect(agent.requests).toHaveLength(2);
  });

  it('a refill cut short by the shutdown is filled after the restart', async () => {
    const [a] = await jobsWithQuestions('a');
    const step = agentFailure('прервано', true);
    agent.steps.push(() => { bot.shutdown(); return step(); });
    await answer(a!);
    await bot.settled();
    bot = startBot();
    agent.steps.push(agentStep('a'));
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['a']);
  });

  it('the spent daily budget pauses all refills until the next UTC day, with one try', async () => {
    const [a, b] = await jobsWithQuestions('a', 'b');
    applications = createTestApplier(database, { tracker, agent, lockPath, now: () => now, settings: { ...testApplySettings, maxMicrosPerDay: 1 } }).applications;
    bot = startBot();
    collectGate = gate();
    await say('/run collect');
    await answer(a!);
    await answer(b!);
    collectGate.open();
    await bot.settled();
    expect(agent.requests).toEqual([]);
    expect(texts.filter((text) => text.startsWith('<b>apply</b>'))).toHaveLength(1);
    expect(texts.at(-1)).toContain('форма ждёт, заполню после 00:00 UTC');
    expect(bot.queue.waiting).toHaveLength(2);
    expect(bot.refillWait()).toContain('дневной лимит');

    agent.steps.push(agentStep('a'), agentStep('b'));
    agent.costMicros = 0;
    now = at('2026-11-04T23:59:00Z');
    await timers.fireDue();
    expect(agent.requests).toEqual([]);
    now = at('2026-11-05T00:00:00Z');
    await timers.fireDue();
    await bot.settled();
    expect(started).toEqual(['collect', 'a', 'b']);
  });

  it('waits for a browser held by a CLI run and lets work without the browser go first', async () => {
    const [a] = await jobsWithQuestions('a');
    await schedule('score', '30 9 * * *');
    cliHoldsBrowser();
    await answer(a!);
    await bot.scheduler.catchUp();
    await bot.settled();
    expect(started).toEqual(['score']);
    expect(bot.queue.waiting).toHaveLength(1);
    expect(texts.some((text) => text.includes('после ответа'))).toBe(false);

    now = at('2026-11-04T10:01:00Z');
    await timers.fireDue();
    expect(bot.queue.waiting).toHaveLength(1);
    rmSync(lockPath);
    agent.steps.push(agentStep('a'));
    now = at('2026-11-04T10:02:00Z');
    await timers.fireDue();
    await bot.settled();
    expect(started).toEqual(['score', 'a']);
  });

  it('gives up on a busy browser after a bounded number of tries and says so', async () => {
    const [a] = await jobsWithQuestions('a');
    await schedule('collect', '30 9 * * *');
    cliHoldsBrowser();
    await answer(a!);
    await bot.scheduler.catchUp();
    for (let minutes = 2; minutes <= 90; minutes += 2) {
      now = new Date(at('2026-11-04T10:00:00Z').getTime() + minutes * 60_000);
      await bot.settled();
      for (const [key, entry] of [...timers.pending]) if (entry.at <= now.getTime() && timers.pending.delete(key)) entry.callback();
      await bot.settled();
    }
    expect(bot.queue.waiting).toEqual([]);
    expect(agent.requests).toEqual([]);
    expect(texts.filter((text) => text.startsWith('Не заполнено заново: браузер занят'))).toHaveLength(1);
    expect(texts.filter((text) => text.includes('⛔ <b>collect</b> по расписанию'))).toHaveLength(1);
    expect(await schedules.recentRuns(owner, 10)).toHaveLength(1);
    // Nothing is lost: the answers are still there for the next start.
    expect(await applications.awaitingRefill(owner.id)).toHaveLength(1);
  });

  it('drops a waiting job that another apply run filled and a schedule changed meanwhile', async () => {
    const [a] = await jobsWithQuestions('a');
    const id = await schedule('score', '30 9 * * *');
    collectGate = gate();
    await say('/run collect');
    await answer(a!);
    await bot.scheduler.catchUp();
    await tick();
    expect(bot.queue.waiting).toHaveLength(2);
    await applications.dropRefill(owner.id, (await database.job.findFirstOrThrow({ where: { title: 'Job a' } })).id);
    await schedules.setEnabledById(owner, id, false);
    collectGate.open();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect(agent.requests).toEqual([]);
    expect(bot.queue.waiting).toEqual([]);
  });

  // ── Missed scheduled runs ──

  it('runs a schedule missed no more than 6 hours ago once after a start, and not again after another', async () => {
    await schedule('collect', '0 5,9 * * *', '2026-11-01T00:00:00Z', '2026-11-03T09:00:00Z');
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect(log.some((line) => line.startsWith('догоняю пропущенный запуск по расписанию: collect 2026-11-04T09:00'))).toBe(true);
    expect(bot.scheduler.nextAt).toEqual(at('2026-11-05T05:00:00Z'));
    await bot.scheduler.catchUp();
    bot = startBot();
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['collect']);
  });

  it('does not repeat a scheduled run whose process died in the middle', async () => {
    const id = await schedule('collect', '0 9 * * *');
    now = at('2026-11-04T09:00:00Z');
    await schedules.startRun(owner, 'collect', 'schedule', id);
    now = at('2026-11-04T10:00:00Z');
    expect((await schedules.list(owner))[0]).toMatchObject({ lastStatus: 'running', lastRunAt: '2026-11-04T09:00:00.000Z' });
    await schedules.failInterrupted(owner);
    expect((await schedules.list(owner))[0]).toMatchObject({ lastStatus: 'error', lastSummary: expect.stringContaining('прервано') });
    await bot.resume();
    await bot.settled();
    expect(started).toEqual([]);
  });

  it('skips a run missed more than 6 hours ago with a log line, and one planned before the last edit', async () => {
    await schedule('collect', '59 3 * * *');
    await schedule('score', '0 9 * * *', '2026-11-04T09:30:00Z');
    await bot.resume();
    await bot.settled();
    expect(started).toEqual([]);
    expect(log.filter((line) => line.startsWith('пропущен запуск по расписанию'))).toHaveLength(1);
  });

  it('a scheduled run waiting at the shutdown runs after the restart', async () => {
    await schedule('score', '1 10 * * *');
    await bot.scheduler.refresh();
    collectGate = gate();
    await say('/run collect');
    now = at('2026-11-04T10:01:00Z');
    await timers.fireDue();
    expect(bot.queue.waiting).toHaveLength(1);
    bot.shutdown();
    collectGate.open();
    await bot.settled();
    expect(started).toEqual(['collect']);
    bot = startBot();
    await bot.resume();
    await bot.settled();
    expect(started).toEqual(['collect', 'score']);
  });

  it('catches up after sleep: the latest missed time once', async () => {
    await schedule('collect', '0 * * * *', '2026-11-04T10:00:00Z', '2026-11-04T10:00:00Z');
    await bot.scheduler.refresh();
    now = at('2026-11-04T13:30:00Z');
    await timers.fireDue();
    await bot.settled();
    expect(started).toEqual(['collect']);
    expect(bot.scheduler.nextAt).toEqual(at('2026-11-04T14:00:00Z'));
  });

  it('overlapping refreshes leave one timer', async () => {
    await schedule('collect', '0 11 * * *');
    await Promise.all([bot.scheduler.refresh(), bot.scheduler.refresh(), bot.scheduler.refresh()]);
    expect(timers.pending.size).toBe(1);
  });
});
