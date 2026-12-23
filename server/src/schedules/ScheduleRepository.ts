import type { Prisma, PrismaClient, Schedule as ScheduleRecord, TaskRun as TaskRunRecord } from '../../generated/prisma/client.js';
import { storedOptions } from './ScheduleRules.js';
import type { PipelineTask } from './ScheduleRules.js';
import type { FinishedTaskRun, NewSchedule, NewTaskRun, Schedule, TaskRun } from './ScheduleService.js';

function toSchedule(record: ScheduleRecord): Schedule {
  return {
    id: record.id, task: record.task, cron: record.cron, timezone: record.timezone, enabled: record.enabled,
    options: storedOptions(record.task, record.options),
    lastRunAt: record.lastRunAt?.toISOString() ?? null, lastStatus: record.lastStatus, lastSummary: record.lastSummary,
    createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString(),
  };
}

function toRun(record: TaskRunRecord): TaskRun {
  return {
    id: record.id, task: record.task, trigger: record.trigger, scheduleId: record.scheduleId,
    startedAt: record.startedAt.toISOString(), finishedAt: record.finishedAt?.toISOString() ?? null,
    status: record.status, summary: record.summary,
  };
}

const taskOrder: Record<PipelineTask, number> = { collect: 0, score: 1, cycle: 2, hunt: 3, apply: 4 };

type LastRun = Readonly<{ lastRunAt: Date; lastStatus: TaskRunRecord['status']; lastSummary: string | null }>;

/**
 * Writes the schedule's last run unless a newer one is there already. `updatedAt` is kept: it is the owner's
 * last edit, and missed runs are counted from it.
 */
async function recordLastRun(tx: Prisma.TransactionClient, ownerId: string, scheduleId: string, run: LastRun): Promise<void> {
  const where = { id: scheduleId, userId: ownerId };
  const schedule = await tx.schedule.findFirst({ where, select: { updatedAt: true, lastRunAt: true } });
  if (!schedule || (schedule.lastRunAt && schedule.lastRunAt > run.lastRunAt)) return;
  await tx.schedule.updateMany({ where, data: { ...run, updatedAt: schedule.updatedAt } });
}

/** Schedules and task runs are always read and changed together with their owner. */
export class ScheduleRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async list(ownerId: string): Promise<Schedule[]> {
    const records = await this.prisma.schedule.findMany({ where: { userId: ownerId } });
    return records.map(toSchedule).sort((a, b) => taskOrder[a.task] - taskOrder[b.task]);
  }

  async find(ownerId: string, id: string): Promise<Schedule | null> {
    const record = await this.prisma.schedule.findFirst({ where: { id, userId: ownerId } });
    return record ? toSchedule(record) : null;
  }

  /** One schedule per task: a new one is created off, an existing one keeps `enabled`, unless `enabled` is given. */
  async upsert(ownerId: string, fields: NewSchedule): Promise<{ schedule: Schedule; created: boolean }> {
    const key = { userId_task: { userId: ownerId, task: fields.task } };
    const existed = await this.prisma.schedule.findUnique({ where: key, select: { id: true } });
    const data = { cron: fields.cron, timezone: fields.timezone, options: JSON.stringify(fields.options), ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}) };
    const record = await this.prisma.schedule.upsert({
      where: key,
      create: { userId: ownerId, task: fields.task, enabled: false, ...data },
      update: data,
    });
    return { schedule: toSchedule(record), created: !existed };
  }

  async setEnabledByTask(ownerId: string, task: PipelineTask, enabled: boolean): Promise<Schedule | null> {
    const { count } = await this.prisma.schedule.updateMany({ where: { userId: ownerId, task }, data: { enabled } });
    if (!count) return null;
    const record = await this.prisma.schedule.findUnique({ where: { userId_task: { userId: ownerId, task } } });
    return record ? toSchedule(record) : null;
  }

  async setEnabledById(ownerId: string, id: string, enabled: boolean): Promise<Schedule | null> {
    const { count } = await this.prisma.schedule.updateMany({ where: { id, userId: ownerId }, data: { enabled } });
    return count ? this.find(ownerId, id) : null;
  }

  async delete(ownerId: string, id: string): Promise<boolean> {
    const { count } = await this.prisma.schedule.deleteMany({ where: { id, userId: ownerId } });
    return count > 0;
  }

  async createRun(ownerId: string, run: NewTaskRun): Promise<TaskRun> {
    const record = await this.prisma.$transaction(async (tx) => {
      const created = await tx.taskRun.create({
        data: {
          userId: ownerId, task: run.task, trigger: run.trigger, scheduleId: run.scheduleId, startedAt: run.startedAt,
          status: run.status, finishedAt: run.finishedAt ?? null, summary: run.summary ?? null,
        },
      });
      if (run.scheduleId) {
        await recordLastRun(tx, ownerId, run.scheduleId, { lastRunAt: run.startedAt, lastStatus: run.status, lastSummary: run.summary ?? null });
      }
      return created;
    });
    return toRun(record);
  }

  async finishRun(ownerId: string, id: string, finished: FinishedTaskRun): Promise<TaskRun | null> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.taskRun.updateMany({ where: { id, userId: ownerId }, data: finished });
      if (!count) return null;
      const record = await tx.taskRun.findUniqueOrThrow({ where: { id } });
      if (record.scheduleId) {
        await recordLastRun(tx, ownerId, record.scheduleId, { lastRunAt: record.startedAt, lastStatus: finished.status, lastSummary: finished.summary });
      }
      return toRun(record);
    });
  }

  async recentRuns(ownerId: string, limit: number): Promise<TaskRun[]> {
    const records = await this.prisma.taskRun.findMany({
      where: { userId: ownerId }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: limit,
    });
    return records.map(toRun);
  }

  async failRunning(ownerId: string, now: Date, summary: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const running = await tx.taskRun.findMany({ where: { userId: ownerId, status: 'running' } });
      const { count } = await tx.taskRun.updateMany({
        where: { userId: ownerId, status: 'running' }, data: { status: 'error', finishedAt: now, summary },
      });
      for (const run of running) {
        if (run.scheduleId) await recordLastRun(tx, ownerId, run.scheduleId, { lastRunAt: run.startedAt, lastStatus: 'error', lastSummary: summary });
      }
      return count;
    });
  }
}
