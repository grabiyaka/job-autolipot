import { createBrokerBrowser } from '../../plugins/browser-broker.js';
import type { BrokerStatus } from '../../plugins/browser-broker.js';
import { createPrismaClient } from '../../plugins/database.js';
import { JobRepository } from '../../src/jobs/JobRepository.js';
import { JobService } from '../../src/jobs/JobService.js';
import type { LinkedinLoginApi, Logger } from '../../src/searches/SearchTypes.js';
import { UserRepository } from '../../src/users/UserRepository.js';
import { createLinkedinLogin } from './create-linkedin-login.js';
import { createSearchService } from './create-searches.js';

/**
 * The collector writes jobs only through JobService; users are read just to resolve an owner by email.
 * The bot passes its own login check, so a sign-out seen here is reported at once.
 */
export function createCollector(
  databaseUrl: string, browserSocket: string, log: Logger, linkedin: Pick<LinkedinLoginApi, 'check'> = createLinkedinLogin(browserSocket),
) {
  const prisma = createPrismaClient(databaseUrl);
  const users = new UserRepository(prisma);
  return {
    searches: createSearchService(prisma, new JobService(new JobRepository(prisma)), { now: () => new Date() }, { log, browserSocket, linkedin }),
    async activeUserId(email: string): Promise<string | null> {
      const found = await users.findByEmail(email.trim().toLowerCase());
      return found && !found.disabled ? found.user.id : null;
    },
    /** Asks the browser broker whether it answers; rejects with BrowserUnavailableError when it does not. */
    pingBrowser: (signal?: AbortSignal): Promise<BrokerStatus> => createBrokerBrowser({ socketPath: browserSocket }).ping(signal),
    close: () => prisma.$disconnect(),
  };
}
