import { parseArgs } from 'node:util';
import type { AgentBackend } from '../plugins/environment.js';
import { heldLinkedinLine, usd } from '../src/applications/ApplicationRules.js';
import type {
  AnswerReport, ApplicationView, FillReport, LoginRequeueLine, PendingView, QuestionView, SubmitReport,
} from '../src/applications/ApplicationTypes.js';

/** Argument parsing and printing of `npm run apply`. Pure, so it is tested without a database or an agent. */

export type ApplyCommand =
  | Readonly<{ action: 'help' }>
  | Readonly<{ action: 'fill'; user: string | null; limit?: number; jobId?: string; auto?: boolean; agent?: AgentBackend }>
  | Readonly<{ action: 'list'; user: string | null }>
  | Readonly<{ action: 'submit'; user: string | null; applicationId: string }>
  | Readonly<{ action: 'reject'; user: string | null; applicationId: string }>
  | Readonly<{ action: 'manualApplied'; user: string | null; applicationId: string }>
  | Readonly<{ action: 'requeueLogin'; user: string | null; dryRun: boolean }>
  | Readonly<{ action: 'answer'; user: string | null; questionId: string; answer: string }>;

export const applyUsageHint = 'Использование: npm run apply -- [--user <email>] [--limit N] [--job <id>] [--auto] [--agent claude|deepseek] | --list | --submit <id> | --reject <id> | --manual-applied <id> | --requeue-login [--dry-run] | --answer <questionId> "<ответ>"';

export function applyCommand(args: readonly string[]): ApplyCommand {
  const { values, positionals } = parseArgs({
    args: [...args], allowPositionals: true,
    options: {
      user: { type: 'string' }, limit: { type: 'string' }, job: { type: 'string' }, list: { type: 'boolean' }, auto: { type: 'boolean' }, agent: { type: 'string' },
      submit: { type: 'string' }, reject: { type: 'string' }, 'manual-applied': { type: 'string' }, answer: { type: 'string' },
      'requeue-login': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { action: 'help' };
  const user = values.user?.trim() || null;
  const manualApplied = values['manual-applied'];
  const modes = [
    values.list && '--list', values.submit && '--submit', values.reject && '--reject', manualApplied && '--manual-applied', values.answer && '--answer',
    values['requeue-login'] && '--requeue-login',
  ].filter(Boolean);
  if (modes.length > 1) throw new Error(`Можно только одно из ${modes.join(', ')}. ${applyUsageHint}`);
  if (modes.length && (values.limit || values.job || values.auto)) throw new Error(`--limit, --job и --auto — только для заполнения. ${applyUsageHint}`);
  if (values['dry-run'] && !values['requeue-login']) throw new Error(`--dry-run — только с --requeue-login. ${applyUsageHint}`);
  if (values.agent !== undefined && values.agent !== 'claude' && values.agent !== 'deepseek') throw new Error(`--agent — claude или deepseek. ${applyUsageHint}`);
  const agent = values.agent as AgentBackend | undefined;
  if (values.answer) {
    if (positionals.length !== 1 || !positionals[0]!.trim()) throw new Error(`--answer <questionId> "<ответ>": ответ — один аргумент в кавычках. ${applyUsageHint}`);
    return { action: 'answer', user, questionId: values.answer, answer: positionals[0]! };
  }
  if (positionals.length) throw new Error(`Лишние аргументы: ${positionals.join(' ')}. ${applyUsageHint}`);
  if (values['requeue-login']) return { action: 'requeueLogin', user, dryRun: values['dry-run'] ?? false };
  if (values.list) return { action: 'list', user };
  if (values.submit) return { action: 'submit', user, applicationId: values.submit };
  if (values.reject) return { action: 'reject', user, applicationId: values.reject };
  if (manualApplied) return { action: 'manualApplied', user, applicationId: manualApplied };
  let limit: number | undefined;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit — целое число от 1.');
  }
  return {
    action: 'fill', user, ...(limit !== undefined ? { limit } : {}), ...(values.job ? { jobId: values.job } : {}),
    ...(values.auto ? { auto: true } : {}), ...(agent ? { agent } : {}),
  };
}

const stopWords: Record<FillReport['stopped'], string> = {
  end: 'подходящих вакансий больше нет',
  limit: 'достигнут лимит запусков агента (--limit / APPLY_MAX_PER_RUN)',
  budget: 'достигнут дневной лимит затрат (APPLY_MAX_USD_PER_DAY)',
  aborted: 'остановлено',
};

export function filledLines(application: Pick<ApplicationView, 'filled'>): string[] {
  return application.filled.map((item) => `    ${item.field}: ${item.value}`);
}

export function fillLines(report: FillReport): string[] {
  const lines: string[] = [];
  for (const item of report.resent) lines.push(`Job-Tracker: ${item.title} — ${item.result}`);
  if (!report.lines.length && !report.heldLinkedin) lines.push('Подходящих вакансий в To Apply нет.');
  for (const line of report.lines) {
    lines.push(`${line.status.padEnd(11)} ${line.title} — ${line.company}${line.costMicros ? ` (${usd(line.costMicros)})` : ''}`);
    lines.push(`    ${line.note}`);
  }
  for (const application of report.ready) {
    lines.push('', `Ждёт ✅: ${application.jobTitle} — ${application.company}`, `  ${application.url}`, ...filledLines(application),
      `  отправить: npm run apply -- --user <email> --submit ${application.id}`);
  }
  for (const application of report.manual) lines.push('', ...manualLines(application));
  for (const question of report.questions) lines.push('', ...questionLines(question));
  if (report.heldLinkedin) lines.push('', heldLinkedinLine(report.heldLinkedin));
  lines.push('', `Итог: ${stopWords[report.stopped]}; потрачено сегодня ${usd(report.spentTodayMicros)} из ${usd(report.budgetMicros)}.`);
  return lines;
}

export function requeueLines(items: readonly LoginRequeueLine[], dryRun: boolean): string[] {
  if (!items.length) return ['Вакансий, ушедших в «подать вручную» из-за входа в LinkedIn, нет.'];
  const lines = items.flatMap((item) => [
    `${item.outcome.padEnd(14)} ${item.title} — ${item.company}`,
    `    ${item.message ?? item.note.replace(/\s+/g, ' ').slice(0, 300)}`,
  ]);
  const returned = items.filter((item) => item.outcome === 'returned').length;
  return [...lines, '', dryRun
    ? `Подходит: ${items.length}. Ничего не изменено; вернуть — та же команда без --dry-run.`
    : `Возвращено в To Apply: ${returned} из ${items.length}.`];
}

/** A job only the owner can apply to: the link, the reason and the «подал сам» command. */
export function manualLines(application: ApplicationView): string[] {
  return [`Подать вручную: ${application.jobTitle} — ${application.company}`, `  ${application.applyUrl ?? application.url}`,
    ...(application.note ? [`  ${application.note}`] : []),
    `  подал сам: npm run apply -- --user <email> --manual-applied ${application.id}`];
}

export function questionLines(question: QuestionView): string[] {
  return [`Вопрос ${question.id} (${question.jobTitle} — ${question.company}):`, `  ${question.text}`,
    `  ответить: npm run apply -- --user <email> --answer ${question.id} "<ответ>"`];
}

export function pendingLines(pending: PendingView): string[] {
  const lines: string[] = [];
  lines.push(pending.ready.length ? 'Ждут ✅:' : 'Заполненных попыток, ждущих ✅, нет.');
  for (const application of pending.ready) {
    lines.push(`  ${application.id}  ${application.jobTitle} — ${application.company}`, `    ${application.url}`,
      ...filledLines(application).map((line) => `  ${line}`));
  }
  if (pending.manual.length) lines.push('', 'Подать вручную (затем --manual-applied <id>):');
  for (const application of pending.manual) {
    lines.push(`  ${application.id}  ${application.jobTitle} — ${application.company}`, `    ${application.applyUrl ?? application.url}`,
      ...(application.note ? [`    ${application.note}`] : []));
  }
  lines.push('', pending.questions.length ? 'Открытые вопросы:' : 'Открытых вопросов нет.');
  for (const question of pending.questions) lines.push(`  ${question.id}  ${question.jobTitle} — ${question.company}`, `    ${question.text}`);
  return lines;
}

export function submitLines(report: SubmitReport): string[] {
  return [`${report.application.status}: ${report.application.jobTitle} — ${report.application.company}`, `  ${report.message}`];
}

export function answerLines(report: AnswerReport): string[] {
  return [
    `Записано в банк ответов: ${report.question.text} → ${report.question.answer ?? ''}`,
    report.requeued ? 'Все вопросы попытки закрыты: вакансия снова в очереди, следующий запуск заполнит форму заново.'
      : report.remaining ? `Осталось вопросов по этой попытке: ${report.remaining}.` : '',
  ].filter(Boolean);
}
