import 'dotenv/config';
import { once } from 'node:events';
import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { createGuest, login, logout, rateLimit, register, requireAccount } from './auth.js';
import { purgeExpiredAccounts } from './account-cleanup.js';
import { migrate, pool } from './db.js';
import { HttpError, storageLimitError } from './http.js';
import { ProviderError } from './providers.js';
import { conversationRoutes } from './conversation.js';
import { branchRoutes } from './branches.js';
import { siwcAuthRoutes, siwcRoutes } from './siwc.js';
import { learningRoutes } from './learning.js';
import { deckImportRoutes } from './deck-import.js';
import { materialRoutes } from './materials.js';
import { workspaceEntry, workspaceRoutes } from './workspace.js';

const app = express();
app.disable('x-powered-by');
const trustedProxy = Number(process.env.TRUST_PROXY_HOPS ?? 0);
if (Number.isInteger(trustedProxy) && trustedProxy > 0) app.set('trust proxy', trustedProxy);

app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  next();
});

const configuredOrigin = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : null;
const webPort = process.env.WEB_PORT ?? '5173';
const localOrigins = new Set(['http://127.0.0.1:' + webPort, 'http://localhost:' + webPort]);
const api = express.Router();
api.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.get('sec-fetch-site') === 'cross-site' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    res.status(403).json({ error: 'Cross-site requests are blocked.' });
    return;
  }
  const origin = req.get('origin');
  if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    try {
      const caller = new URL(origin).origin;
      const directOrigin = req.protocol + '://' + req.get('host');
      const allowed = configuredOrigin ? caller === configuredOrigin
        : caller === directOrigin || localOrigins.has(caller);
      if (!allowed) {
        res.status(403).json({ error: 'This request must come from the Study AI workspace.' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'This request must come from the Study AI workspace.' });
      return;
    }
  }
  next();
});
api.use(rateLimit(300, 60_000));
api.use('/materials', express.json({ limit: '7mb' }));
api.use('/artifacts', express.json({ limit: '768kb' }));
api.use(express.json({ limit: '256kb' }));

api.get('/health', async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true });
});
api.post('/auth/register', rateLimit(10, 60_000), register);
api.post('/auth/guest', rateLimit(60, 60_000), createGuest);
api.post('/auth/login', rateLimit(10, 60_000), login);
api.post('/auth/logout', logout);
api.use(siwcAuthRoutes);
api.use(workspaceEntry);
api.use(requireAccount, workspaceRoutes, materialRoutes, learningRoutes, deckImportRoutes, branchRoutes, siwcRoutes, conversationRoutes);
api.use((_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use('/api', api);

const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  error = storageLimitError(error) ?? error;
  if (error instanceof HttpError || error instanceof ProviderError) {
    res.status(error.status).json({
      error: error.message,
      code: error instanceof ProviderError ? error.category : error.code,
      details: error instanceof HttpError ? error.details : undefined,
    });
  } else if (error instanceof z.ZodError) {
    const problem = error.issues[0];
    const field = problem?.path.join('.');
    res.status(400).json({ error: field ? 'Check the ' + field + ' field. ' + problem.message : 'Check the submitted fields.' });
  } else if (error?.type === 'entity.too.large') {
    res.status(413).json({ error: 'This request exceeds the maximum upload size.' });
  } else if (error?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'The request must contain valid JSON.' });
  } else if (error?.code === '23505') {
    res.status(409).json({ error: 'That value is already in use.' });
  } else if (error?.code === '23503') {
    res.status(409).json({ error: 'A related study item has changed. Refresh the workspace.' });
  } else if (error?.code === '22021') {
    res.status(400).json({ error: 'The submitted content contains unsupported characters.' });
  } else {
    console.error('API request failed', error instanceof Error ? error.name : 'UnknownError', error?.code ?? '');
    res.status(500).json({ error: 'The workspace could not complete this request.' });
  }
};
app.use(errorHandler);

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
try {
  await migrate();
  const listener = app.listen(port, host);
  await once(listener, 'listening');
  console.log('Study AI listening on http://' + host + ':' + port);
  let shuttingDown = false;
  let cleaning = false;
  async function cleanup() {
    if (cleaning || shuttingDown) return;
    cleaning = true;
    try {
      await purgeExpiredAccounts();
    } catch (error) {
      console.error('Could not clean up expired accounts and sessions.', error instanceof Error ? error.name : 'UnknownError');
    } finally {
      cleaning = false;
    }
  }
  const cleanupTimer = setInterval(() => void cleanup(), 60_000);
  cleanupTimer.unref();
  void cleanup();
  const close = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(cleanupTimer);
    listener.close(() => void pool.end());
    listener.closeIdleConnections();
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
} catch (error) {
  console.error('Study AI API could not start.', error instanceof Error ? error.message : '');
  await pool.end();
  process.exitCode = 1;
}
