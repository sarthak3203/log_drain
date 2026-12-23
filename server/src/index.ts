import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import logRoutes from './routes/logs';
import searchRoutes from './routes/search';
import authRoutes from './routes/auth';
import alertRoutes from './routes/alerts';
import statsRoutes from './routes/stats';
import agentRoutes from './routes/agent';
import { generalApiLimiter } from './middleware/rateLimiter';

const app = express();
// Only the Nginx container may supply a client IP. Both production Compose
// files reserve this address; direct callers' forwarded headers are ignored.
app.set('trust proxy', ['172.30.250.3/32']);
app.use(helmet());
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json({ limit: '5mb' }));
//app.use(morgan('combined'));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/api/v1', generalApiLimiter);
app.use('/api/v1', authRoutes);
app.use('/api/v1', logRoutes);
app.use('/api/v1', searchRoutes);
app.use('/api/v1', alertRoutes);
app.use('/api/v1', statsRoutes);
app.use('/api/v1', agentRoutes);

app.use((err: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const type = (err as Error & { type?: string }).type;
  if (type === 'entity.parse.failed' || type === 'entity.too.large') {
    const status = type === 'entity.parse.failed' ? 400 : 413;
    // Parser errors can contain the raw body in body, message and stack.
    console.error('Request body rejected:', { type, status });
    res.status(status).json({ error: status === 400 ? 'Invalid JSON payload' : 'Request payload too large' });
    return;
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Log Drain Service running on port ${PORT}`);
});

export default app;
