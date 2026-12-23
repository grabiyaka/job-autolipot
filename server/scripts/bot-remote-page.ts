import type { Actor } from '../framework/core/actor.js';
import { ApplicationError } from '../framework/core/errors.js';
import type { ApplicationApi, AwaitedQuestion, QuestionView, RefillJob } from '../src/applications/ApplicationTypes.js';
import type { ScheduleService, ScheduleView } from '../src/schedules/ScheduleService.js';
import { agentQuestionSnapshotLimit, scheduleSnapshotLimit } from '../src/trackers/TrackerTypes.js';
import type { AgentQuestionSnapshot, AutopilotCommandUpdate, LinkedinSnapshot, ScheduleSnapshot } from '../src/trackers/TrackerTypes.js';

/**
 * The agent's questions and the schedules on the Job-Tracker page (docs/job-tracker-remote.md): their snapshots
 * and the commands answerQuestions / scheduleSet / scheduleDelete. The poller sends and finishes; here is what they do.
 * An answer's text never gets into a command's output or the log.
 */

export type RemotePage = Readonly<{
  owner: Actor;
  applications: Pick<ApplicationApi, 'awaitedQuestions' | 'answerQuestion'>;
  /** The bot's own refill after the last answer, the same as after a reply in Telegram. */
  refill: Readonly<{
    start(job: RefillJob): void;
    /** Why it would wait («занято: …»); null when it starts now. */
    waitText(): string | null;
  }>;
  schedules: Pick<ScheduleService, 'list' | 'put' | 'find' | 'remove'>;
  /** Plans the timer again after a change. */
  replan(): Promise<void>;
  /** The last known LinkedIn login of the agent's browser; without it (or on null) the field is not sent. */
  linkedin?: () => LinkedinSnapshot | null;
}>;

export type CommandResult = Readonly<Required<Pick<AutopilotCommandUpdate, 'appendOutput'>> & { status: 'done' | 'failed' }>;

const done = (appendOutput: string): CommandResult => ({ status: 'done', appendOutput });
const failed = (appendOutput: string): CommandResult => ({ status: 'failed', appendOutput });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ── Snapshots ──

function questionSnapshot(question: AwaitedQuestion): AgentQuestionSnapshot {
  const { id, applicationId, jobId, trackerJobId, jobTitle, company, applyUrl, text, createdAt } = question;
  return { id, applicationId, jobId, trackerJobId, jobTitle, company, applyUrl, text, createdAt };
}

function scheduleSnapshot(schedule: ScheduleView): ScheduleSnapshot {
  const { id, task, cron, timezone, enabled, options, nextRunAt, lastRunAt, lastStatus, lastSummary } = schedule;
  return { id, task, cron, timezone, enabled, options, nextRunAt, lastRunAt, lastStatus, lastSummary };
}

export const questionSnapshots = async ({ owner, applications }: RemotePage): Promise<AgentQuestionSnapshot[]> =>
  (await applications.awaitedQuestions(owner.id, agentQuestionSnapshotLimit)).map(questionSnapshot);

export const scheduleSnapshots = async ({ owner, schedules }: RemotePage): Promise<ScheduleSnapshot[]> =>
  (await schedules.list(owner)).slice(0, scheduleSnapshotLimit).map(scheduleSnapshot);

/**
 * One snapshot of the heartbeat: due when it differs from what JT has or was sent long ago, so a change from
 * anywhere (JT, Telegram, a finished task, the CLI) goes out with the next poll.
 */
export class SnapshotFeed<T> {
  private sent: { text: string; at: number } | null = null;

  constructor(private readonly read: () => Promise<T>, private readonly everyMs: number) {}

  async due(now: Date): Promise<T | null> {
    const value = await this.read();
    return this.sent && this.sent.text === JSON.stringify(value) && now.getTime() - this.sent.at < this.everyMs ? null : value;
  }

  /** JT has taken this value. */
  delivered(value: T, now: Date): void {
    this.sent = { text: JSON.stringify(value), at: now.getTime() };
  }

  /** The next poll sends it even when nothing changed. */
  renew(): void {
    this.sent = null;
  }
}

// ── Commands ──

type Answer = Readonly<{ questionId: string; answer: string }>;

function answersOf(payload: unknown): Answer[] | null {
  const answers = isRecord(payload) ? payload.answers : null;
  if (!Array.isArray(answers) || !answers.length) return null;
  const valid = answers.every((item): item is Answer => isRecord(item) && typeof item.questionId === 'string' && typeof item.answer === 'string');
  return valid ? answers : null;
}

/** The reason an answer was not taken. Only the domain's own messages: others (Prisma) may quote the answer. */
const refusal = (error: unknown): string => (error instanceof ApplicationError ? error.message : 'внутренняя ошибка бота, ответ не записан.');

/**
 * Writes every answer to the bank; a question that takes none is reported and does not stop the others. Jobs whose
 * last question got closed are filled again once all answers are in.
 */
export async function answerQuestions(page: RemotePage, payload: unknown): Promise<CommandResult> {
  const answers = answersOf(payload);
  if (!answers) return failed('Нет ответов: нужен список { questionId, answer }.');
  const problems: string[] = [];
  const latest = new Map<string, Readonly<{ question: QuestionView; remaining: number }>>();
  const refills = new Map<string, QuestionView>();
  let accepted = 0;
  for (const { questionId, answer } of answers) {
    try {
      const report = await page.applications.answerQuestion(page.owner.id, questionId, answer, 'manual');
      accepted++;
      latest.set(report.question.jobId, report);
      if (report.requeued) refills.set(report.question.jobId, report.question);
    } catch (error) {
      problems.push(`Вопрос ${questionId}: ${refusal(error)}`);
    }
  }
  const jobs = [...latest].map(([jobId, { question, remaining }]) => {
    const name = `${question.jobTitle} — ${question.company}`;
    if (!refills.has(jobId)) return `${name}: ${remaining ? `осталось вопросов ${remaining}.` : 'вопросов не осталось, форма заново не заполняется: вакансия уже не ждёт ответов.'}`;
    const wait = page.refill.waitText();
    return `${name}: все вопросы закрыты, ${wait ? `форма в очереди (${wait}).` : 'заполняю форму заново.'} Итог придёт в Telegram.`;
  });
  for (const job of refills.values()) page.refill.start(job);
  const output = [`Записано ответов: ${accepted} из ${answers.length}.`, ...jobs, ...problems].join('\n');
  return accepted ? done(output) : failed(output);
}

/** Creates or replaces the task's schedule together with `enabled`; ScheduleService checks the cron, the time zone and the flags. */
export async function setSchedule(page: RemotePage, payload: unknown): Promise<CommandResult> {
  if (!isRecord(payload)) return failed('Нет данных расписания.');
  const { task, cron, timezone, enabled, options } = payload;
  if (typeof task !== 'string' || typeof cron !== 'string') return failed('Укажите задачу и cron.');
  if (typeof enabled !== 'boolean') return failed('enabled — да или нет.');
  if (timezone !== undefined && timezone !== null && typeof timezone !== 'string') return failed('Часовой пояс — строка.');
  if (options !== undefined && options !== null && !isRecord(options)) return failed('Флаги задачи должны быть объектом.');
  const { schedule, created } = await page.schedules.put(page.owner, {
    task, cron, enabled, ...(timezone ? { timezone } : {}), ...(options ? { options } : {}),
  });
  await page.replan();
  const state = schedule.enabled ? `включено, следующий запуск ${schedule.nextRunAt ?? 'не ожидается'}` : 'выключено';
  return done(`Расписание ${created ? 'создано' : 'заменено'}: ${schedule.task} ${schedule.cron} (${schedule.timezone}), ${state}.`);
}

export async function deleteSchedule(page: RemotePage, payload: unknown): Promise<CommandResult> {
  if (!isRecord(payload) || typeof payload.scheduleId !== 'string' || !payload.scheduleId) return failed('Не указано расписание (scheduleId).');
  const schedule = await page.schedules.find(page.owner, payload.scheduleId);
  if (!schedule) return failed('Расписание не найдено.');
  await page.schedules.remove(page.owner, schedule.id);
  await page.replan();
  return done(`Расписание удалено: ${schedule.task} ${schedule.cron}.`);
}
