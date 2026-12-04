import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { createServer as createViteServer } from 'vite';
import { sqlite, db, uploadsDir } from './src/db/index.ts';
import { createApiRouter } from './src/server/apiRouter.ts';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Support multi-file onboarding document uploads (validated server-side per file <= 5MB)
  // and retain raw payload bytes for payout webhook HMAC-SHA256 signature verification
  app.use(
    express.json({
      limit: '25mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  // Mount HRIS REST API routes
  app.use('/api', createApiRouter({ sqlite, db, uploadsDir }));

  // Handle unmatched /api/* routes cleanly with 404 JSON
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (isProd && fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*splat', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Kestrel HR server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Kestrel HR server:', err);
  process.exit(1);
});
