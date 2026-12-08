import { publicProcedure, t } from '../../api/trpc';
import { getPublicStatus } from './status';

/** status.public: the public status page's data (todo 19 renders it). */
export const statusRouter = t.router({
  public: publicProcedure.query(async ({ ctx }) => {
    ctx.resHeaders.set('cache-control', 'public, max-age=15');
    return getPublicStatus();
  }),
});
