/**
 * Job-Tracker (JT) is a separate app that keeps the candidate profile and the To Apply list.
 * The client below is its AI API (`/api/ai/*`) as this app uses it; plugins/job-tracker.ts implements it.
 */

export type TrackerUser = Readonly<{ id: string; email: string; name: string | null }>;

/** `profile-context`: the prompt-ready markdown and its revision, or "unchanged since that ETag". */
export type TrackerProfileContext =
  | Readonly<{ status: 'modified'; markdown: string; revision: number; etag: string | null }>
  | Readonly<{ status: 'not_modified' }>;

/** A vacancy as JT accepts it into To Apply. */
export type TrackerJobInput = Readonly<{
  jobTitle: string;
  companyName: string;
  vacancyUrl: string;
  jobDescription?: string;
  location?: string;
  source?: string;
  externalId?: string;
  postedAt?: string;
}>;

/** The outcome of one batch item, in the order the items were sent. */
export type TrackerPushResult =
  | Readonly<{ index: number; status: 'created'; jobId: string }>
  | Readonly<{ index: number; status: 'duplicate_opportunity'; jobId: string }>
  | Readonly<{ index: number; status: 'already_applied'; applicationId: string }>
  | Readonly<{ index: number; status: 'invalid'; errors: string[] }>;

export const trackerVerdicts = ['STRONG_FIT', 'GOOD_FIT', 'WEAK_FIT', 'NOT_A_FIT'] as const;
export type TrackerVerdict = typeof trackerVerdicts[number];

export type TrackerEvaluationInput = Readonly<{
  score: number;
  verdict: TrackerVerdict;
  summary: string;
  profileRevision: number;
  evaluatorName: string;
  model?: string;
  redFlags?: readonly string[];
}>;

/** One page of JT's evaluation worklist (`GET /api/ai/jobs`), oldest first. */
export type TrackerJobPage = Readonly<{ ids: string[]; nextCursor: string | null }>;
export type TrackerWorklistQuery = Readonly<{ evaluation: 'none' | 'stale' | 'needed' | 'any'; cursor?: string | null }>;

/** One To Apply row of `GET /api/ai/jobs` with what applying needs. */
export type TrackerToApplyJob = Readonly<{ id: string; title: string; company: string; url: string; source: string | null }>;
export type TrackerToApplyPage = Readonly<{ items: TrackerToApplyJob[]; nextCursor: string | null }>;

/** Body of `POST /api/ai/jobs/:id/application` (strict on JT's side). */
export type TrackerApplicationInput = Readonly<{ appliedAt?: string; channel: string; agentName: string; note?: string }>;

/** Body of `POST /api/ai/jobs/:id/handoff`: the agent cannot apply, the owner does it on JT's Manual Apply page. */
export type TrackerHandoffInput = Readonly<{ reason: string; agentName: string; applyUrl?: string }>;

/** `handed_off` (200, also on a repeat); `not_found` (404): the job is no longer in To Apply. */
export type TrackerHandoffResult = 'handed_off' | 'not_found';

/** `returned` (200, also when it was not handed off); `not_found` (404): deleted, converted or not the token user's. */
export type TrackerHandoffCancelResult = 'returned' | 'not_found';

/** `deleted` (200); `not_found` (404): already deleted or not the token user's. */
export type TrackerRemoveResult = 'deleted' | 'not_found';

/**
 * `created` (201) and `already_applied` (200) both mean "JT has it as APPLIED".
 * `not_found` (404): the job is no longer in To Apply (converted by hand) — not to be retried.
 * `conflict` (409): ambiguous company or a company + title duplicate; the owner sorts it out in JT.
 */
export type TrackerMarkResult =
  | Readonly<{ status: 'created' | 'already_applied'; applicationId: string }>
  | Readonly<{ status: 'not_found' }>
  | Readonly<{ status: 'conflict'; message: string }>;

/** At most this many vacancies go into one batch request. */
export const trackerBatchLimit = 50;

export interface JobTrackerClient {
  whoami(): Promise<Readonly<{ user: TrackerUser }>>;
  /** Pass the last ETag to get `not_modified` while the profile is unchanged. */
  profileContext(etag?: string | null): Promise<TrackerProfileContext>;
  /** 1–50 items; one bad item fails only itself. */
  pushJobs(items: readonly TrackerJobInput[]): Promise<TrackerPushResult[]>;
  /** A page (up to 100) of the token user's To Apply rows; pass `nextCursor` back for the next one. */
  listJobs(query: TrackerWorklistQuery): Promise<TrackerJobPage>;
  /** Appends an evaluation to a JT opportunity. */
  recordEvaluation(trackerJobId: string, evaluation: TrackerEvaluationInput): Promise<void>;
  /** A page (up to 100) of To Apply rows with title, company and URL, oldest first; jobs handed off to the owner are left out. */
  listToApply(cursor?: string | null): Promise<TrackerToApplyPage>;
  /** Moves the job from To Apply to the owner's Manual Apply list in JT. */
  handOff(trackerJobId: string, input: TrackerHandoffInput): Promise<TrackerHandoffResult>;
  /** Returns a handed-off job from Manual Apply to To Apply (`DELETE /api/ai/jobs/:id/handoff`). */
  cancelHandoff(trackerJobId: string): Promise<TrackerHandoffCancelResult>;
  /** Deletes a To Apply row whose vacancy is closed on the job board (`DELETE /api/ai/jobs/:id`). */
  removeJob(trackerJobId: string): Promise<TrackerRemoveResult>;
  /** Turns the To Apply row into an APPLIED Application; call only after a real submit. */
  markApplied(trackerJobId: string, input: TrackerApplicationInput): Promise<TrackerMarkResult>;
}

/**
 * `unavailable`: network error, timeout or 5xx — worth retrying later.
 * `unauthorized`: the token is wrong, revoked or lacks a scope (401/403).
 * `rate_limited`: 429. `rejected`: JT refused the request itself (400, 404, …).
 */
export type TrackerErrorKind = 'unavailable' | 'unauthorized' | 'rate_limited' | 'rejected';

/** Messages never contain the token. */
export class TrackerError extends Error {
  override name = 'TrackerError';
  constructor(readonly kind: TrackerErrorKind, message: string, readonly status: number | null = null) {
    super(message);
  }
}

// ── What other domains (scoring) get from this one ──

export type TrackerProfile = Readonly<{
  markdown: string;
  revision: number;
  fetchedAt: Date;
  /** True when JT did not confirm this copy during the call (it was unreachable, or not asked). */
  fromCache: boolean;
}>;

export type TrackerPushReport = {
  /** Created in JT and marked as synced. */
  created: number;
  /** Evaluations sent for jobs created in JT earlier whose evaluation did not get through then. */
  backfilled: number;
  /** Already in JT's To Apply list: skipped here. */
  duplicates: number;
  /** Already applied to in JT: skipped here. */
  alreadyApplied: number;
  /** Refused by JT's validation; the jobs stay queued. */
  invalid: { jobId: string; errors: string[] }[];
  /**
   * Created in JT, but the evaluation could not be sent (JT failed in between). They are still marked
   * as synced, since sending them again would only hit `duplicate_opportunity`; the next run sends
   * their evaluations from JT's worklist.
   */
  unevaluated: string[];
  /** Queued jobs this run did not send (beyond one batch, or after `error`); the next run sends them. */
  remaining: number;
  error: string | null;
};

export type TrackerPushOptions = Readonly<{ model?: string }>;

export interface TrackerApi {
  /** Refreshes the owner's JT profile by ETag; falls back to the stored copy when JT is unreachable. */
  profile(ownerId: string): Promise<TrackerProfile>;
  /**
   * First sends the missing evaluations of jobs JT already has (its `evaluation=none` worklist),
   * then one batch (up to 50) of the owner's queued, not yet synced jobs with their scores.
   * JT allows 60 requests a minute and each created job costs one more for its evaluation, so a run
   * stops after one batch and the next run sends the rest. JT failures end up in the report.
   */
  pushQueued(ownerId: string, options?: TrackerPushOptions): Promise<TrackerPushReport>;
}

/** What applying needs from Job-Tracker: the To Apply list and the "applied" mark. */
export interface TrackerApplyApi {
  /** The owner's whole To Apply list, oldest first (at most 1000 rows). JT failures are thrown as ApplicationError. */
  listToApply(ownerId: string): Promise<TrackerToApplyJob[]>;
  /**
   * Records in JT that the owner applied to this To Apply row. `channel` is free text in JT
   * (linkedin_easy_apply by default, company_site, company_site_manual).
   * Outages and refusals are thrown as TrackerError, so the caller can retry later.
   */
  markApplied(ownerId: string, trackerJobId: string, details: Readonly<{ appliedAt: Date; note?: string; channel?: string }>): Promise<TrackerMarkResult>;
  /**
   * The agent cannot apply (`manual`, or `failed` for good): JT moves the job to the owner's Manual Apply
   * page with the reason and the form's link, and stops listing it in To Apply. JT failures are thrown.
   */
  handOff(ownerId: string, trackerJobId: string, details: Readonly<{ reason: string; applyUrl?: string | null }>): Promise<TrackerHandoffResult>;
  /** The job was handed off by mistake: JT returns it from Manual Apply to To Apply. JT failures are thrown. */
  cancelHandoff(ownerId: string, trackerJobId: string): Promise<TrackerHandoffCancelResult>;
  /** The vacancy is closed on the job board: JT deletes the job from To Apply. JT failures are thrown. */
  removeJob(ownerId: string, trackerJobId: string): Promise<TrackerRemoveResult>;
  /** False when JOB_TRACKER_URL / JOB_TRACKER_TOKEN are not set. */
  readonly configured: boolean;
}

// ── Commands from the Job-Tracker page (the bot polls them, docs/job-tracker-remote.md) ──

export const autopilotCommandKinds = [
  'run', 'stop', 'searchAdd', 'searchToggle', 'searchDelete', 'answerQuestions', 'scheduleSet', 'scheduleDelete',
] as const;
export type AutopilotCommandKind = typeof autopilotCommandKinds[number];
export const autopilotCommandStatuses = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type AutopilotCommandStatus = typeof autopilotCommandStatuses[number];

/**
 * A command the owner queued on JT's autopilot page. `task` and `options` are what JT checked; the bot
 * checks them again before running. `payload` carries the fields of the other commands (`{}` for run and stop).
 * `output` is plain text, no HTML.
 */
export type AutopilotCommand = Readonly<{
  id: string;
  kind: AutopilotCommandKind;
  task: string | null;
  options: unknown;
  payload: unknown;
  status: AutopilotCommandStatus;
  output: string;
  createdAt: string;
  claimedAt: string | null;
  finishedAt: string | null;
}>;

/** The last run of a saved hunt search as JT shows it. */
export type HuntSearchLastRun = Readonly<{ startedAt: string; created: number; described: number; stopped: string; error: string | null }>;

/** One saved agent search (`source: agent`) of the owner in the snapshot JT keeps for its page. */
export type HuntSearchSnapshot = Readonly<{
  id: string;
  site: string;
  siteLabel: string;
  keywords: string;
  location: string | null;
  includeTitle: readonly string[];
  excludeTitle: readonly string[];
  enabled: boolean;
  lastRun: HuntSearchLastRun | null;
}>;

/** JT keeps at most this many searches in the snapshot. */
export const huntSearchSnapshotLimit = 200;

/** An open question of a job that still needs input, as JT's page shows it. */
export type AgentQuestionSnapshot = Readonly<{
  id: string;
  applicationId: string;
  jobId: string;
  trackerJobId: string | null;
  jobTitle: string;
  company: string;
  applyUrl: string | null;
  text: string;
  createdAt: string;
}>;

/** One cron schedule of the bot (one per task). */
export type ScheduleSnapshot = Readonly<{
  id: string;
  task: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  options: object;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: 'running' | 'ok' | 'error' | 'aborted' | 'busy' | null;
  lastSummary: string | null;
}>;

/** Whether the agent's browser is signed in to LinkedIn. */
export type LinkedinSnapshot = Readonly<{ status: 'ok' | 'signed_out' | 'unknown'; checkedAt: string | null }>;

/** JT keeps at most this many questions and schedules in the snapshots. */
export const agentQuestionSnapshotLimit = 200;
export const scheduleSnapshotLimit = 20;

/** Body of `POST /api/ai/autopilot/poll`: the bot's heartbeat with what it runs now. */
export type AutopilotHeartbeat = Readonly<{
  /** True only on the first poll after the bot started: JT fails the commands left `running`. */
  startup: boolean;
  runningTask: string | null;
  runningSince: string | null;
  detail: string | null;
  /** The owner's agent searches; left out, JT keeps the snapshot it has. */
  searches?: readonly HuntSearchSnapshot[];
  /** Open questions, schedules and the LinkedIn login; each left out keeps what JT has. */
  questions?: readonly AgentQuestionSnapshot[];
  schedules?: readonly ScheduleSnapshot[];
  linkedin?: LinkedinSnapshot;
}>;

/** Body of `PATCH /api/ai/autopilot/commands/:id`; `appendOutput` goes after the text already there. */
export type AutopilotCommandUpdate = Readonly<{ status?: 'running' | 'done' | 'failed'; appendOutput?: string }>;

/**
 * The autopilot part of JT's AI API (scope `ai:autopilot`). Failures are thrown as TrackerError:
 * 403 (the token lacks the scope) is `unauthorized`, 404/409 on update (not this owner's or already finished) `rejected`.
 */
export interface AutopilotCommandClient {
  /** Sends the heartbeat and claims the next queued command (stop before run); null when there is none. */
  poll(heartbeat: AutopilotHeartbeat, signal?: AbortSignal): Promise<AutopilotCommand | null>;
  update(commandId: string, update: AutopilotCommandUpdate): Promise<void>;
}
