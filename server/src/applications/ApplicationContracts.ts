import type { LinkedinLoginApi } from '../searches/SearchTypes.js';

/**
 * Ports of the applications domain. Composition backs ApplyAgent with plugins/claude-agent.ts and
 * ApplyBrowser with plugins/browser-lock.ts; tests pass fakes.
 */

/**
 * fill: stop before sending; submit: resume the fill session and send (Easy Apply);
 * submit_fresh: a new run that fills an external form again from `startUrl` and sends it once.
 */
export type ApplyAgentMode = 'fill' | 'submit' | 'submit_fresh';

export type AgentSpend = Readonly<{
  tokens: Readonly<{ input: number; cacheRead: number; output: number }>;
  costMicros: number;
}>;

export type ApplyAgentRequest = Readonly<{
  prompt: string;
  systemPrompt: string;
  schema: object;
  mode: ApplyAgentMode;
  /** The page the run starts on; the guard allows its host (the job page, or the form for submit_fresh). */
  startUrl?: string;
  resumeSessionId?: string;
  signal?: AbortSignal;
}>;

/** One tool call the guard saw; only the facts the domain needs. */
/** `submit`: the guard counted this allowed click as the one send click; absent when the guard did not say. */
export type AgentToolCall = Readonly<{ tool: string; decision: 'allow' | 'deny'; reason?: string; submit?: boolean }>;

export type ApplyAgentResult = AgentSpend & Readonly<{
  /** The structured answer, not validated yet. */
  output: unknown;
  sessionId: string;
  turns: number;
  durationMs: number;
  toolCalls: AgentToolCall[];
  /** Where the run's files (system prompt, guard log) are kept. */
  runDir: string | null;
  /** Image files of the screenshots the agent took, in order; empty when it took none (or they could not be saved). */
  screenshots: string[];
}>;

/** The agent failed (no `claude`, timeout, no answer); what it already spent is still counted. */
export class ApplyAgentError extends Error {
  override name = 'ApplyAgentError';
  constructor(
    message: string,
    readonly spend: AgentSpend,
    readonly details: Readonly<{
      sessionId?: string; runDir?: string; toolCalls?: AgentToolCall[]; screenshots?: string[]; aborted?: boolean; unavailable?: boolean;
    }> = {},
  ) {
    super(message);
  }
}

export interface ApplyAgent {
  run(request: ApplyAgentRequest): Promise<ApplyAgentResult>;
}

/**
 * A cheap look at the job page before an agent run. `gone`: the page answers 404/410, the vacancy is closed.
 * `unknown`: anything else (200, 429, a network error) — the agent decides.
 */
export interface JobPageProbe {
  check(url: string, signal?: AbortSignal): Promise<'gone' | 'unknown'>;
}

/** No probe (tests, no network): every page goes to the agent. */
export const noPageProbe: JobPageProbe = { check: async () => 'unknown' };

/** Whether the agent Chromium is signed in to LinkedIn; asked while the service holds the browser. */
export type LinkedinGate = Pick<LinkedinLoginApi, 'check'>;

/** No check (HTTP, tests without LinkedIn): every LinkedIn job goes to the agent. */
export const noLinkedinGate: LinkedinGate = { check: async () => ({ status: 'ok', checkedAt: null, detail: '' }) };

/** The shared agent Chromium: one task at a time. `acquire` throws when it is busy. */
export interface ApplyBrowser {
  acquire(task: string): Readonly<{ release(): void }>;
}

export type ApplySettings = Readonly<{
  /** Path of the CV copy the agent uploads (agentUploadPath of the plugin); null when not configured. */
  cvPath: string | null;
  /** APPLY_MAX_PER_RUN. */
  maxPerRun: number;
  /** APPLY_MAX_USD_PER_DAY in micro-dollars. */
  maxMicrosPerDay: number;
  /**
   * APPLY_AUTO_SUBMIT: the fill run sends the form itself (one send click, guard mode submit_fresh)
   * instead of stopping before Submit and waiting for ✅.
   */
  autoSubmit: boolean;
}>;
