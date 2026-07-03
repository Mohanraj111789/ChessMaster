const express = require('express');
const cors    = require('cors');
const helmet  = require('helmet');
const morgan  = require('morgan');

const { apiLimiter }  = require('./middleware/rateLimiter');
const errorHandler    = require('./middleware/errorHandler');
const { getHealth }   = require('./controllers/dashboardController');

const authRoutes       = require('./routes/authRoutes');
const studentRoutes    = require('./routes/studentRoutes');
const homeworkRoutes   = require('./routes/homeworkRoutes');
const submissionRoutes = require('./routes/submissionRoutes');
const correctionRoutes = require('./routes/correctionRoutes');
const dashboardRoutes  = require('./routes/dashboardRoutes');
const classroomRoutes  = require('./routes/classroomRoutes');

const app = express();

/* ── Parse allowed origins from env ──────────────────────────────────────────
   CLIENT_URL can be comma-separated for multiple frontend domains.
   e.g. "https://app.vercel.app,https://custom.com"
────────────────────────────────────────────────────────────────────────────── */
function parseAllowedOrigins() {
  const raw = process.env.CLIENT_URL || 'http://localhost:5173';
  return raw.split(',').map((u) => u.trim()).filter(Boolean);
}
const allowedOrigins = parseAllowedOrigins();

const corsOptions = {
  origin: (origin, callback) => {
    // Allow no-origin requests (mobile, curl, server-to-server)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

/* ── Security headers ────────────────────────────────────────────────────────
   Helmet is configured to NOT block the headers that Socket.io needs.
   Specifically:
   - crossOriginEmbedderPolicy must be false (blocks SharedArrayBuffer but
     also interferes with WebSocket in some browsers)
   - crossOriginOpenerPolicy set to same-origin-allow-popups (safer than
     blocking cross-origin entirely)
────────────────────────────────────────────────────────────────────────────── */
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false,   // disable CSP here; set it manually if needed
}));

/* ── CORS — must be registered BEFORE all routes ────────────────────────────
   This also handles the preflight OPTIONS requests that the browser sends
   before Socket.io polling requests.
────────────────────────────────────────────────────────────────────────────── */
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));   // pre-flight for all routes

/* ── Logging ─────────────────────────────────────────────────────────────── */
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

/* ── Body parsers ────────────────────────────────────────────────────────── */
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false, limit: '10mb' }));

/* ── Rate limiter ────────────────────────────────────────────────────────── */
app.use('/api', apiLimiter);

/* ── Health check ────────────────────────────────────────────────────────── */
app.get('/api/health', getHealth);

/* ── API Routes ──────────────────────────────────────────────────────────── */
app.use('/api/auth',        authRoutes);
app.use('/api/students',    studentRoutes);
app.use('/api/homework',    homeworkRoutes);
app.use('/api/submissions', submissionRoutes);
app.use('/api/corrections', correctionRoutes);
app.use('/api/dashboard',   dashboardRoutes);
app.use('/api/classrooms',  classroomRoutes);

/* ── 404 ─────────────────────────────────────────────────────────────────── */
app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

/* ── Global error handler ────────────────────────────────────────────────── */
app.use(errorHandler);

module.exports = app;
