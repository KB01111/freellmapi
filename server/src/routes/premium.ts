import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDb } from '../db/index.js';
import { catalogBaseUrl, getSyncState, syncCatalog } from '../services/catalog-sync.js';

export const premiumRouter = Router();

function statusPayload() {
  const row = getDb().prepare('SELECT COUNT(*) AS c FROM models WHERE enabled = 1').get() as { c: number } | undefined;
  return {
    catalogUrl: catalogBaseUrl(),
    modelCount: row?.c ?? 0,
    catalog: getSyncState(),
  };
}

/** GET /api/premium — catalog URL, enabled model count, and sync state. */
premiumRouter.get('/', (_req: Request, res: Response) => {
  res.json(statusPayload());
});

/** POST /api/premium/sync — manual "check for updates now". */
premiumRouter.post('/sync', async (_req: Request, res: Response) => {
  await syncCatalog(true);
  res.json(statusPayload());
});
