import { isWall, linkedinBase } from './LinkedinParser.js';
import type { BrowserLink, LinkedinLoginStatus } from './SearchTypes.js';

/**
 * Whether the agent Chromium is signed in to LinkedIn, decided from what /feed shows. The broker reads only
 * the page's `<main>`, so the navigation bar is not seen: a feed is told by its own content.
 */

export const linkedinFeedUrl = `${linkedinBase}/feed/`;

export type LinkedinPageEvidence = Readonly<{
  url: string;
  title: string;
  /** HTTP status of the opening, when the browser gave one. */
  httpStatus?: number | null;
  /** Left out until the page was read. */
  text?: string;
  links?: readonly BrowserLink[];
}>;

const signInTitle = /\b(?:log ?in|sign ?in|sign ?up)\b|войти|вход/i;
/** Lines of the login form; /feed may show it without changing its address. */
const loginField = /^\s*(?:email or phone|email|password)\s*$/im;
const loginHelp = /^\s*(?:forgot password\?|join now|new to linkedin\?.*|sign in with .*)\s*$/im;
const startPost = /^\s*start a post\s*$/im;
/** Authors and posts: a guest never gets them on /feed. */
const feedLink = /^\/(?:in\/|feed\/update\/)/;

function linkedinPath(value: string): string | null {
  try {
    const url = new URL(value);
    return url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com') ? url.pathname : null;
  } catch { return null; }
}

/** `unknown` for everything that is neither clearly a login page nor clearly the feed. */
export function linkedinLoginStatus(page: LinkedinPageEvidence): LinkedinLoginStatus {
  const path = linkedinPath(page.url);
  if (path === null) return 'unknown';
  if (isWall(page.url) || path.startsWith('/signup')) return 'signed_out';
  // A refusal (429, 999, 5xx) says nothing about the session.
  if (page.httpStatus && page.httpStatus >= 400) return 'unknown';
  if (signInTitle.test(page.title)) return 'signed_out';
  if (!/^\/feed(?:\/|$)/.test(path)) return 'unknown';
  const text = page.text ?? '';
  if (startPost.test(text) || page.links?.some((link) => feedLink.test(linkedinPath(link.href) ?? ''))) return 'ok';
  return loginField.test(text) && loginHelp.test(text) ? 'signed_out' : 'unknown';
}
