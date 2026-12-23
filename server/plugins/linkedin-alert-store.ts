import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What the owner was last told about the LinkedIn login, kept in a small JSON file next to the browser lock,
 * so a restart of the bot neither repeats a warning nor forgets that one was sent.
 */

export type LinkedinAlertState = Readonly<{ status: 'ok' | 'signed_out'; /** When the last warning went out. */ alertedAt: string | null }>;

export type LinkedinAlertStore = Readonly<{
  /** Null when nothing was saved yet or the file is unreadable. */
  load(): LinkedinAlertState | null;
  save(state: LinkedinAlertState): void;
}>;

/** server/data/linkedin-login.json, independent of the working directory. */
export const defaultLinkedinAlertPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'linkedin-login.json');

export function linkedinAlertStore(file: string = defaultLinkedinAlertPath): LinkedinAlertStore {
  return {
    load() {
      try {
        const { status, alertedAt } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        if (status !== 'ok' && status !== 'signed_out') return null;
        return { status, alertedAt: typeof alertedAt === 'string' && !Number.isNaN(Date.parse(alertedAt)) ? alertedAt : null };
      } catch { return null; }
    },
    save(state) {
      mkdirSync(path.dirname(file), { recursive: true });
      const next = `${file}.tmp`;
      writeFileSync(next, `${JSON.stringify(state)}\n`);
      renameSync(next, file);
    },
  };
}
