import { createBrokerBrowser } from '../../plugins/browser-broker.js';
import { pause } from '../../plugins/http.js';
import { LinkedinLoginService } from '../../src/searches/LinkedinLoginService.js';

/** The LinkedIn login check on the shared agent Chromium; nothing connects until the first `check`. */
export function createLinkedinLogin(browserSocket: string): LinkedinLoginService {
  return new LinkedinLoginService(createBrokerBrowser({ socketPath: browserSocket }), { now: () => new Date() }, pause);
}
