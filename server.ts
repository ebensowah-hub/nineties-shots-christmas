import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { db } from './src/server/db';
import { sendStorageAwareError } from './src/server/httpErrors';
import { createCorsMiddleware } from './src/server/cors';
import { AdminUser, AnalyticsEvent } from './src/types';
import { createPublicRateLimiter, readBoundedString } from './src/server/publicProtection';

const inquiryRateLimit = createPublicRateLimiter(
  5, 15 * 60 * 1000, 'Too many inquiries from this network. Please try again later.'
);
const analyticsRateLimit = createPublicRateLimiter(
  60, 60 * 1000, 'Too many analytics events from this network. Please try again shortly.'
);
import { uploadPortfolioImage, deleteStorageImage, MAX_FILE_SIZE_BYTES, checkStorageStatus } from './src/server/storageService';
import {
  getLiveRateToGHS,
  getAllRatesToGHS,
  calculateGHSConversion,
  SUPPORTED_CURRENCIES
} from './src/server/currencyService';
import {
  checkLoginRateLimit,
  recordFailedLogin,
  clearLoginAttempts,
  validateFinancialFields,
  checkRateDeviation
} from './src/server/validation';

interface AuthenticatedRequest extends Request {
  adminUser?: AdminUser;
}

function asyncRoute<T extends Request = Request>(
  handler: (req: T, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req as T, res, next)).catch(next);
  };
}

function sendOperationError(res: Response, err: any, fallbackMessage: string): void {
  const code = err?.code;
  if (code === 'STORAGE_UNAVAILABLE') {
    res.status(503).json({ error: 'STORAGE_UNAVAILABLE', message: 'Durable storage is temporarily unavailable. No financial changes were accepted.' });
    return;
  }
  if (code === 'FINANCIAL_RECORD_LOCKED') {
    res.status(409).json({ error: 'FINANCIAL_RECORD_LOCKED', message: err.message || 'Financial history is immutable. Record a payment, refund or adjustment instead.' });
    return;
  }
  if (code === 'INVALID_FINANCIAL_VALUE') {
    res.status(400).json({ error: 'VALIDATION_FAILED', message: err.message || 'Financial values are invalid.' });
    return;
  }
  if (code === 'CLIENT_IDENTITY_CONFLICT') {
    res.status(409).json({ error: 'CLIENT_IDENTITY_CONFLICT', message: err.message || 'This email address or phone number already belongs to another client.' });
    return;
  }
  if (code === 'DUPLICATE_CONVERSION') {
    res.status(409).json({ error: 'INQUIRY_ALREADY_CONVERTED', message: err.message || 'This inquiry has already been converted.' });
    return;
  }
  if (code === 'CLIENT_LINK_REVIEW_REQUIRED') {
    res.status(409).json({ error: 'CLIENT_LINK_REVIEW_REQUIRED', message: err.message || 'This legacy booking needs an explicit client-link review before deletion.' });
    return;
  }
  if (code === 'RECORD_NOT_FOUND') {
    res.status(409).json({ error: 'RELATED_RECORD_MISSING', message: err.message || 'A related record is missing; no changes were accepted.' });
    return;
  }
  res.status(500).json({ error: fallbackMessage });
}

async function startServer() {
  const app = express();
  const configuredProxyHops = process.env.TRUST_PROXY_HOPS;
  const proxyHops = configuredProxyHops === undefined
    ? (process.env.NODE_ENV === 'production' ? 1 : false)
    : Number(configuredProxyHops);
  if (proxyHops === false || (typeof proxyHops === 'number' && Number.isInteger(proxyHops) && proxyHops >= 0)) {
    app.set('trust proxy', proxyHops);
  } else {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
  }

  // Baseline browser security headers. HSTS is emitted only when Express
  // recognizes the request as HTTPS through the configured trusted proxy.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('Content-Security-Policy-Report-Only',
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self' https://aistudio.google.com; img-src 'self' data: blob: https://res.cloudinary.com; font-src 'self' data: https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self' 'unsafe-inline'; connect-src 'self' https: wss:");
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
  });

  const rawPort = process.env.PORT;
  const nginxPort = process.env.NGINX_PORT ? parseInt(process.env.NGINX_PORT, 10) : null;
  const isBehindNginxProxy = Boolean(nginxPort && (process.env.CONTROL_PLANE_PORT || process.env.DEFAULT_APP_PORT));
  let PORT = 8080;

  if (rawPort) {
    const parsed = parseInt(rawPort, 10);
    if (!isNaN(parsed) && parsed > 0) {
      if (isBehindNginxProxy && nginxPort && parsed === nginxPort) {
        // When running behind the AI Studio Nginx reverse proxy (where Nginx binds to NGINX_PORT, typically 8080),
        // Node cannot bind to the same port and must bind to the internal proxy target (typically 3000).
        const defaultAppPort = process.env.DEFAULT_APP_PORT ? parseInt(process.env.DEFAULT_APP_PORT, 10) : 3000;
        PORT = !isNaN(defaultAppPort) && defaultAppPort > 0 ? defaultAppPort : 3000;
      } else {
        // In standalone Cloud Run (or when not conflicting with Nginx), accept process.env.PORT exactly as provided (including 8080)
        PORT = parsed;
      }
    }
  } else {
    PORT = isBehindNginxProxy ? 3000 : 8080;
  }

  // Bind the HTTP server before potentially slow Firestore initialization.
  // Render must be able to detect the service port while durable storage initializes.
  let databaseReady = false;

  // Enforce an explicit allowlist for cross-origin frontend/API requests.
  app.use(createCorsMiddleware());

  // JSON payload parser
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Keep data-dependent API routes unavailable until Firestore initialization and
  // required seeding have completed. The health endpoint remains reachable so the
  // host can observe readiness without blocking the process from binding its port.
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || databaseReady) {
      next();
      return;
    }
    res.status(503).json({
      status: 'initializing',
      error: 'STORAGE_INITIALIZING',
      message: 'Durable storage is initializing. Please retry shortly.'
    });
  });

  // Static uploads directory for portfolio images
  const uploadsDir = path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use('/uploads', express.static(uploadsDir));

  // Multer memory storage configuration
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_SIZE_BYTES
    }
  });

  // Request logger for API routes
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      const start = Date.now();
      res.on('finish', () => {
        const duration = Date.now() - start;
        console.log(`[API] ${req.method} ${req.path} -> ${res.statusCode} (${duration}ms)`);
      });
    }
    next();
  });

  // ==================== AUTH MIDDLEWARE ====================
  const requireAdminAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;
    let token = '';

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    } else if (req.headers['x-admin-token']) {
      token = String(req.headers['x-admin-token']).trim();
    }

    if (!token) {
      res.status(401).json({ error: 'Unauthorized: Admin authentication token required' });
      return;
    }

    let adminUser: AdminUser | null;
    try {
      adminUser = await db.validateSession(token);
    } catch (err: any) {
      if (err?.code === 'STORAGE_UNAVAILABLE') {
        res.status(503).json({ error: 'STORAGE_UNAVAILABLE', message: 'Administrator authentication is temporarily unavailable because durable storage cannot be reached.' });
        return;
      }
      next(err);
      return;
    }
    if (!adminUser) {
      res.status(401).json({ error: 'Unauthorized: Session invalid or expired. Please log in again.' });
      return;
    }

    req.adminUser = adminUser;

    // Strict Server-Side Password Change Enforcement
    if (adminUser.mustChangePassword) {
      const allowedPaths = ['/api/admin/change-password', '/api/admin/logout', '/api/admin/me'];
      if (!allowedPaths.includes(req.path)) {
        res.status(403).json({
          error: 'PASSWORD_CHANGE_REQUIRED',
          message: 'Password change is required before accessing administrative features.'
        });
        return;
      }
    }

    next();
  };

  // ==================== PUBLIC API ENDPOINTS ====================
  // Production-grade health check that tests database readiness and static asset availability
  app.get('/api/health', async (req, res) => {
    try {
      const dbHealthy = await db.isHealthy();
      const isProd = process.env.NODE_ENV === 'production';
      const frontendReady = !isProd || fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'));

      if (!dbHealthy || !frontendReady) {
        console.warn(`[NINETIES SHOTS] [HEALTH DEGRADED] database=${dbHealthy}, frontendReady=${frontendReady}`);
        res.status(503).json({
          status: 'degraded',
          subsystem: !dbHealthy ? 'database' : 'static_frontend',
          time: new Date().toISOString()
        });
        return;
      }

      res.status(200).json({
        status: 'ok',
        time: new Date().toISOString(),
        brand: 'NINETIES SHOTS'
      });
    } catch (err) {
      res.status(503).json({
        status: 'error',
        time: new Date().toISOString()
      });
    }
  });

  // Public Configuration
  app.get('/api/public/config', async (req, res) => {
    // Public contact details and social links are admin-managed; never serve a stale cached copy.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    try {
      const settings = await db.getSettings();
      res.json({
        brandName: settings.brandName,
        tagline: settings.tagline,
        phone: settings.phone,
        whatsappNumber: settings.whatsappNumber,
        whatsappDefaultMessage: settings.whatsappDefaultMessage,
        email: settings.email,
        location: settings.location,
        availabilityNotice: settings.availabilityNotice,
        heroImage: settings.heroImage,
        heroAlt: settings.heroAlt,
        photographerPortrait: settings.photographerPortrait,
        photographerPortraitAlt: settings.photographerPortraitAlt,
        socials: settings.socials
      });
    } catch (err: any) {
      res.status((err as any)?.code === 'STORAGE_UNAVAILABLE' ? 503 : 500).json({ error: 'Failed to retrieve public configuration' });
    }
  });

  // Public Portfolio (Only Published)
  app.get('/api/public/portfolio', async (req, res) => {
    try {
      const items = await db.getPortfolio(false);
      res.json(items);
    } catch (err: any) {
      if (err?.code === 'STORAGE_UNAVAILABLE') {
        res.status(503).json({ error: 'STORAGE_UNAVAILABLE', message: 'Portfolio data is temporarily unavailable. Please try again shortly.' });
        return;
      }
      res.status(500).json({ error: 'Failed to load portfolio' });
    }
  });

  // Public Services (Only Enabled)
  app.get('/api/public/services', async (req, res) => {
    try {
      const services = await db.getServices(false);
      res.json(services);
    } catch (err: any) {
      if (err?.code === 'STORAGE_UNAVAILABLE') {
        res.status(503).json({ error: 'STORAGE_UNAVAILABLE', message: 'Service information is temporarily unavailable. Please try again shortly.' });
        return;
      }
      res.status(500).json({ error: 'Failed to load services' });
    }
  });

  // Public Inquiry Submission
  app.post(['/api/inquiries', '/api/public/inquire', '/api/inquire', '/api/contact'], inquiryRateLimit, async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'A valid inquiry object is required.' });
        return;
      }
      const fullName = readBoundedString(req.body.fullName ?? req.body.clientName, 'Full name', 150, true);
      const email = readBoundedString(req.body.email, 'Email', 150);
      const phoneOrWhatsapp = readBoundedString(req.body.phoneOrWhatsapp ?? req.body.phone, 'Phone number', 50);
      const shootType = readBoundedString(req.body.shootType ?? 'Editorial & Fashion', 'Shoot type', 100);
      const preferredDate = readBoundedString(req.body.preferredDate, 'Preferred date', 50);
      const location = readBoundedString(req.body.location, 'Location', 150);
      const budgetRange = readBoundedString(req.body.budgetRange, 'Budget range', 100);
      const message = readBoundedString(req.body.message, 'Message', 3000);

      if (!email && !phoneOrWhatsapp) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'At least one contact channel (phone or email) is required.' });
        return;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Please provide a valid email address.' });
        return;
      }

      const inquiry = await db.createInquiry({
        fullName,
        email,
        phoneOrWhatsapp,
        shootType,
        preferredDate,
        location,
        budgetRange,
        message
      });

      res.status(201).json({
        success: true,
        reference: inquiry.reference,
        inquiryId: inquiry.id,
        message: 'Inquiry received securely. We will be in touch shortly.'
      });
    } catch (err: any) {
      if (err instanceof Error && / is (required|too long|must be text)\./.test(err.message)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: err.message });
        return;
      }
      console.error('Error submitting inquiry:', err);
      if (err?.code === 'STORAGE_UNAVAILABLE') {
        res.status(503).json({ error: 'STORAGE_UNAVAILABLE', message: 'Your inquiry could not be saved because durable storage is temporarily unavailable. Please try again shortly.' });
        return;
      }
      res.status(500).json({ error: 'Internal server error while processing inquiry.' });
    }
  });

  // First-party Privacy Analytics Event
  app.post('/api/analytics/event', analyticsRateLimit, async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'A valid analytics event object is required.' });
        return;
      }
      const eventType = readBoundedString(req.body.eventType, 'Event type', 64, true);
      const allowedEventTypes: AnalyticsEvent['eventType'][] = [
        'page_view', 'portfolio_view', 'portfolio_open', 'category_select', 'booking_start',
        'booking_submit', 'whatsapp_click', 'phone_click', 'instagram_click', 'tiktok_click', 'service_inquiry'
      ];
      if (!allowedEventTypes.includes(eventType as AnalyticsEvent['eventType'])) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Unsupported analytics event type.' });
        return;
      }
      const eventPath = readBoundedString(req.body.path, 'Event path', 300);
      const target = readBoundedString(req.body.target, 'Event target', 150);
      const rawMetadata = req.body.metadata ?? {};
      if (typeof rawMetadata !== 'object' || rawMetadata === null || Array.isArray(rawMetadata)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Event metadata must be an object.' });
        return;
      }
      const metadata: Record<string, string | number> = {};
      const entries = Object.entries(rawMetadata as Record<string, unknown>);
      if (entries.length > 30) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Event metadata contains too many fields.' });
        return;
      }
      for (const [key, value] of entries) {
        if (!key || key.length > 64 || !(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
          res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Event metadata contains an unsupported field.' });
          return;
        }
        if (typeof value === 'string' && value.length > 500) {
          res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Event metadata field is too long.' });
          return;
        }
        metadata[key] = value;
      }
      if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 4096) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: 'Event metadata is too large.' });
        return;
      }
      await db.recordAnalyticsEvent({ eventType: eventType as AnalyticsEvent['eventType'], path: eventPath, target, metadata });
      res.json({ success: true });
    } catch (err: any) {
      if (err instanceof Error && / is (required|too long|must be text)\./.test(err.message)) {
        res.status(400).json({ error: 'VALIDATION_FAILED', message: err.message });
        return;
      }
      sendStorageAwareError(res, err, 'Failed to record event');
    }
  });

  // ==================== ADMIN AUTH ENDPOINTS ====================
  app.post('/api/admin/login', async (req, res) => {
    try {
      const { username, password } = req.body;
      const clientIp = req.ip || 'unknown';

      if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
        res.status(400).json({ error: 'Username and password are required' });
        return;
      }
      if (username.length > 128 || password.length > 1024) {
        res.status(400).json({ error: 'Username or password exceeds the allowed length.' });
        return;
      }

      // Per-network throttling only. Avoid username-wide lockouts that an attacker
      // could trigger remotely to deny the legitimate administrator access.
      const rateLimit = checkLoginRateLimit(clientIp, username);
      if (!rateLimit.allowed) {
        // Do not write one Firestore audit document per blocked request. The
        // limiter is process-local and the rejection itself is observable via HTTP 429.
        res.status(429).json({
          error: rateLimit.message || 'Too many login attempts. Please try again later.',
          retryAfterSeconds: rateLimit.retryAfterSeconds
        });
        return;
      }

      const auth = await db.authenticateAdmin(String(username), String(password));
      if (!auth.success) {
        // Record failed attempt
        const { shouldAudit } = recordFailedLogin(clientIp, username);
        if (shouldAudit) {
          await db.addAuditLog(
            'Failed Login Attempt',
            String(username),
            'auth',
            'admin-login',
            `First failed attempt for this IP/username window from IP ${clientIp}`
          );
        }

        res.status(401).json({ error: auth.error || 'Invalid username or password' });
        return;
      }

      // Successful login - clear failed attempts
      clearLoginAttempts(clientIp, username);

      res.json({
        success: true,
        token: auth.token,
        user: auth.user
      });
    } catch (err: any) {
      console.error('Login error:', err);
      sendStorageAwareError(res, err, 'Internal server error during login');
    }
  });

  app.post('/api/admin/logout', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const authHeader = req.headers.authorization;
      let token = '';
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7).trim();
      } else if (req.headers['x-admin-token']) {
        token = String(req.headers['x-admin-token']).trim();
      }

      if (token) {
        await db.deleteSession(token);
      }
      res.json({ success: true, message: 'Logged out successfully' });
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to log out');
    }
  });

  // Revoke all sessions
  app.post('/api/admin/sessions/revoke-all', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const revokedCount = await db.revokeAllSessions(
        req.adminUser!.id,
        req.adminUser!.username
      );

      res.json({
        success: true,
        revokedCount,
        message: 'All active sessions have been revoked.'
      });
    } catch (err: any) {
      console.error('Error revoking sessions:', err);
      sendStorageAwareError(res, err, 'Failed to revoke sessions');
    }
  });

  app.get('/api/admin/me', requireAdminAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.adminUser });
  });

  app.post('/api/admin/change-password', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { currentPassword, newPassword } = req.body;
      if (!currentPassword || !newPassword) {
        res.status(400).json({ error: 'Current password and new password are required' });
        return;
      }

      if (String(newPassword).length < 8) {
        res.status(400).json({ error: 'New password must be at least 8 characters long' });
        return;
      }

      const result = await db.updateAdminPassword(
        req.adminUser!.id,
        String(currentPassword),
        String(newPassword),
        req.adminUser!.username
      );

      if (!result.success) {
        res.status(400).json({ error: result.error || 'Failed to change password' });
        return;
      }

      res.json({
        success: true,
        message: 'Password updated successfully',
        token: result.newToken,
        user: result.user
      });
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to update password');
    }
  });

  // ==================== ADMIN PROTECTED CRUD ====================
  // Dashboard Overview
  app.get('/api/admin/dashboard', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const [stats, inquiries, bookings] = await Promise.all([
        db.getDashboardStats(),
        db.getInquiries(),
        db.getBookings()
      ]);

      const recentInquiries = inquiries.slice(0, 5);
      const upcomingBookings = bookings
        .filter(b => b.bookingStatus !== 'Cancelled')
        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
        .slice(0, 5);

      res.json({
        stats,
        recentInquiries,
        upcomingBookings
      });
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to retrieve dashboard stats');
    }
  });

  // Inquiries Management
  app.get('/api/admin/inquiries', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const search = req.query.search as string;
    const status = req.query.status as string;
    const inquiries = await db.getInquiries(search, status);
    res.json(inquiries);
  }));

  app.get('/api/admin/inquiries/:id', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const inquiry = await db.getInquiryById(req.params.id);
    if (!inquiry) {
      res.status(404).json({ error: 'Inquiry not found' });
      return;
    }
    res.json(inquiry);
  }));

  app.patch('/api/admin/inquiries/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updateInquiry(req.params.id, req.body, req.adminUser!.username);
      if (!updated) {
        res.status(404).json({ error: 'Inquiry not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      sendOperationError(res, err, 'Failed to update inquiry');
    }
  });

  app.post('/api/admin/inquiries/:id/convert-booking', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const inquiry = await db.getInquiryById(req.params.id);
      if (!inquiry) {
        res.status(404).json({ error: 'Inquiry not found' });
        return;
      }

      // Financial validation
      const finValidation = validateFinancialFields(req.body);
      if (!finValidation.valid) {
        res.status(400).json({
          error: 'Validation failed: Invalid financial values',
          details: finValidation.errors
        });
        return;
      }

      const booking = await db.createBooking({
        inquiryId: inquiry.id,
        clientName: inquiry.clientName,
        clientEmail: inquiry.email,
        clientPhone: inquiry.phone,
        serviceTitle: inquiry.shootType,
        date: inquiry.preferredDate || new Date().toISOString().split('T')[0],
        location: inquiry.location || 'Studio',
        quoteAmount: finValidation.sanitized.quoteAmount,
        depositAmount: finValidation.sanitized.depositAmount,
        additionalPayment: finValidation.sanitized.additionalPayment,
        finalPayment: finValidation.sanitized.finalPayment,
        refundAmount: finValidation.sanitized.refundAmount,
        originalAmount: finValidation.sanitized.originalAmount,
        exchangeRate: finValidation.sanitized.exchangeRate,
        bookingStatus: 'Confirmed',
        notes: req.body.notes || `Converted from inquiry ${inquiry.reference}. Message: ${inquiry.message}`
      }, req.adminUser!.username);

      res.status(201).json({ success: true, booking });
    } catch (err) {
      sendOperationError(res, err, 'Failed to convert inquiry to booking');
    }
  });

  app.delete('/api/admin/inquiries/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const success = await db.deleteInquiry(req.params.id, req.adminUser!.username);
      if (!success) {
        res.status(404).json({ error: 'Inquiry not found' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      sendOperationError(res, err, 'Failed to delete inquiry');
    }
  });

  // Bookings Management
  app.get('/api/admin/bookings', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const search = req.query.search as string;
      const status = req.query.status as string;
      const bookings = await db.getBookings(search, status);
      res.json(bookings);
    } catch (err) {
      sendOperationError(res, err, 'Failed to retrieve bookings');
    }
  });

  app.post('/api/admin/bookings', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      // Financial validation
      const finValidation = validateFinancialFields(req.body);
      if (!finValidation.valid) {
        res.status(400).json({
          error: 'Validation failed: Invalid financial values',
          details: finValidation.errors
        });
        return;
      }

      const payload = {
        ...req.body,
        ...finValidation.sanitized
      };

      const booking = await db.createBooking(payload, req.adminUser!.username);
      res.status(201).json(booking);
    } catch (err) {
      sendOperationError(res, err, 'Failed to create booking');
    }
  });

  app.get('/api/admin/bookings/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const booking = await db.getBookingById(req.params.id);
      if (!booking) {
        res.status(404).json({ error: 'Booking not found' });
        return;
      }
      res.json(booking);
    } catch (err) {
      sendOperationError(res, err, 'Failed to retrieve booking');
    }
  });

  app.patch('/api/admin/bookings/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const existing = await db.getBookingById(req.params.id);
      if (!existing) { res.status(404).json({ error: 'Booking not found' }); return; }
      const protectedFields = ['depositAmount', 'additionalPayment', 'finalPayment', 'refundAmount', 'totalPaid', 'paymentStatus'];
      if (protectedFields.some(field => Object.prototype.hasOwnProperty.call(req.body || {}, field))) {
        res.status(409).json({ error: 'FINANCIAL_RECORD_LOCKED', message: 'Payments and refunds must be recorded through the immutable financial event endpoints.' });
        return;
      }
      const mergedFinance = {
        quoteAmount: req.body.quoteAmount !== undefined ? req.body.quoteAmount : existing.quoteAmount,
        originalAmount: req.body.originalAmount !== undefined ? req.body.originalAmount : existing.originalAmount,
        exchangeRate: req.body.exchangeRate !== undefined ? req.body.exchangeRate : existing.exchangeRate
      };
      const finValidation = validateFinancialFields(mergedFinance);
      if (!finValidation.valid) {
        res.status(400).json({ error: 'Validation failed: Invalid financial values', details: finValidation.errors });
        return;
      }
      const updates = {
        ...req.body,
        ...(req.body.quoteAmount !== undefined ? { quoteAmount: finValidation.sanitized.quoteAmount } : {}),
        ...(req.body.originalAmount !== undefined ? { originalAmount: finValidation.sanitized.originalAmount } : {}),
        ...(req.body.exchangeRate !== undefined ? { exchangeRate: finValidation.sanitized.exchangeRate } : {})
      };
      const updated = await db.updateBooking(req.params.id, updates, req.adminUser!.username);
      if (!updated) { res.status(404).json({ error: 'Booking not found' }); return; }
      res.json(updated);
    } catch (err) { sendOperationError(res, err, 'Failed to update booking'); }
  });

  app.post('/api/admin/bookings/:id/payments', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const event = await db.recordBookingPayment(req.params.id, {
        amount: req.body.amount, component: req.body.component, eventDate: req.body.eventDate,
        paymentMethod: req.body.paymentMethod, reference: req.body.reference,
        notes: req.body.notes, idempotencyKey: req.body.idempotencyKey
      }, req.adminUser!.username);
      res.status(201).json(event);
    } catch (err) { sendOperationError(res, err, 'Failed to record payment'); }
  });

  app.post('/api/admin/bookings/:id/refunds', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const event = await db.recordBookingRefund(req.params.id, {
        amount: req.body.amount, eventDate: req.body.eventDate, paymentMethod: req.body.paymentMethod,
        reference: req.body.reference, notes: req.body.notes, idempotencyKey: req.body.idempotencyKey
      }, req.adminUser!.username);
      res.status(201).json(event);
    } catch (err) { sendOperationError(res, err, 'Failed to record refund'); }
  });

  app.post('/api/admin/bookings/:id/payment-reversals', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const event = await db.recordBookingPaymentReversal(req.params.id, {
        relatedEventId: req.body.relatedEventId, amount: req.body.amount,
        eventDate: req.body.eventDate, reason: req.body.reason, idempotencyKey: req.body.idempotencyKey
      }, req.adminUser!.username);
      res.status(201).json(event);
    } catch (err) { sendOperationError(res, err, 'Failed to reverse payment entry'); }
  });

  app.get('/api/admin/finance/events', requireAdminAuth, asyncRoute(async (_req: AuthenticatedRequest, res) => {
    res.json(await db.getFinancialEvents());
  }));

  app.delete('/api/admin/bookings/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const success = await db.deleteBooking(req.params.id, req.adminUser!.username);
      if (!success) {
        res.status(404).json({ error: 'Booking not found' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      sendOperationError(res, err, 'Failed to delete booking');
    }
  });

  // Clients CRM
  app.get('/api/admin/clients', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const search = req.query.search as string;
    const clients = await db.getClients(search);
    res.json(clients);
  }));

  app.get('/api/admin/clients/:id', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const clientData = await db.getClientById(req.params.id);
    if (!clientData) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }
    res.json(clientData);
  }));

  app.patch('/api/admin/clients/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updateClient(req.params.id, req.body, req.adminUser!.username);
      if (!updated) {
        res.status(404).json({ error: 'Client not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      sendOperationError(res, err, 'Failed to update client');
    }
  });

  // Portfolio Management
  app.get('/api/admin/portfolio', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const portfolio = await db.getPortfolio(true);
    res.json(portfolio);
  }));

  app.post('/api/admin/portfolio', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const item = await db.addPortfolioItem(req.body, req.adminUser!.username);
      res.status(200).json(item);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to add portfolio item');
    }
  });

  app.patch('/api/admin/portfolio/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updatePortfolioItem(req.params.id, req.body, req.adminUser!.username);
      if (!updated) {
        res.status(404).json({ error: 'Portfolio item not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to update portfolio item');
    }
  });

  app.delete('/api/admin/portfolio/:id', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const success = await db.deletePortfolioItem(req.params.id, req.adminUser!.username);
    if (!success) {
      res.status(404).json({ error: 'Portfolio item not found' });
      return;
    }
    res.json({ success: true });
  }));

  app.post('/api/admin/portfolio/:id/set-hero', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const success = await db.setHeroImage(req.params.id, req.adminUser!.username);
    if (!success) {
      res.status(404).json({ error: 'Portfolio item not found' });
      return;
    }
    res.json({ success: true });
  }));

  app.post('/api/admin/portfolio/portrait', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const { url, alt } = req.body;
    if (!url) {
      res.status(400).json({ error: 'Portrait image URL is required' });
      return;
    }
    const success = await db.setPhotographerPortrait(url, alt || 'NINETIES SHOTS Photographer Portrait', req.adminUser!.username);
    res.json({ success });
  }));

  // Portfolio Image Upload (Authenticated Admins Only)
  app.post(
    '/api/admin/portfolio/upload',
    requireAdminAuth,
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      upload.single('image')(req, res, (err: any) => {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            res.status(400).json({ error: 'File size exceeds the maximum limit of 15MB.' });
            return;
          }
          res.status(400).json({ error: err.message || 'File upload failed.' });
          return;
        }
        next();
      });
    },
    async (req: AuthenticatedRequest, res: Response) => {
      let uploadedImageUrl: string | undefined;
      try {
        let buffer: Buffer | null = null;
        let originalName = 'upload.jpg';
        let mimeType: string | undefined = undefined;

        if (req.file) {
          buffer = req.file.buffer;
          originalName = req.file.originalname;
          mimeType = req.file.mimetype;
        } else if (req.body?.data || req.body?.image) {
          const raw = String(req.body.data || req.body.image);
          const base64Data = raw.includes(';base64,') ? raw.split(';base64,')[1] : raw;
          buffer = Buffer.from(base64Data, 'base64');
          originalName = req.body.filename || req.body.name || 'upload.jpg';
          mimeType = req.body.mimeType || req.body.type;
        }

        if (!buffer || buffer.length === 0) {
          res.status(400).json({ error: 'No image file provided. Please select an image to upload.' });
          return;
        }

        const result = await uploadPortfolioImage(buffer, originalName, mimeType);
        uploadedImageUrl = result.url;

        await db.addAuditLog(
          'Portfolio Image Uploaded',
          req.adminUser!.username,
          'portfolio',
          result.filename,
          `Image uploaded: ${result.filename} (${Math.round(result.size / 1024)} KB, ${result.storageProvider})`
        );

        res.status(200).json({
          success: true,
          url: result.url,
          filename: result.filename,
          size: result.size,
          mimeType: result.mimeType,
          storageProvider: result.storageProvider,
          browserNotice: result.browserNotice
        });
      } catch (err: any) {
        if (uploadedImageUrl) {
          try {
            const cleaned = await deleteStorageImage(uploadedImageUrl);
            if (!cleaned) console.warn('[Storage] Uploaded image could not be compensated after audit failure:', uploadedImageUrl);
          } catch (cleanupError: any) {
            console.warn('[Storage] Uploaded image compensation failed:', cleanupError?.message || cleanupError);
          }
        }
        if (err?.code === 'STORAGE_UNAVAILABLE') {
          sendStorageAwareError(res, err, 'Image upload could not be finalized because durable audit storage is unavailable.');
          return;
        }
        const isStorageError = err.message?.includes('[PORTFOLIO UPLOAD ERROR]') || err.message?.includes('Cloud media storage unavailable');
        if (isStorageError) {
          console.error('[PORTFOLIO UPLOAD ERROR]', err.message);
          res.status(500).json({ error: err.message });
          return;
        }
        console.warn('[PORTFOLIO UPLOAD FAILED]', err.message);
        res.status(400).json({ error: err.message || 'Failed to process image upload.' });
      }
    }
  );

  // Storage Diagnostic Status (Authenticated Admins Only)
  app.get('/api/admin/portfolio/storage-status', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const status = await checkStorageStatus();
      res.json(status);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to retrieve storage status' });
    }
  });

  // Services Management
  app.get('/api/admin/services', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const services = await db.getServices(true);
    res.json(services);
  }));

  app.post('/api/admin/services', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const srv = await db.addService(req.body, req.adminUser!.username);
      res.status(201).json(srv);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to add service');
    }
  });

  app.patch('/api/admin/services/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updateService(req.params.id, req.body, req.adminUser!.username);
      if (!updated) {
        res.status(404).json({ error: 'Service not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to update service');
    }
  });

  app.delete('/api/admin/services/:id', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const success = await db.deleteService(req.params.id, req.adminUser!.username);
    if (!success) {
      res.status(404).json({ error: 'Service not found' });
      return;
    }
    res.json({ success: true });
  }));

  // Settings Management
  app.get('/api/admin/settings', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    res.json(await db.getSettings());
  }));

  app.patch('/api/admin/settings', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updateSettings(req.body, req.adminUser!.username);
      res.json(updated);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to update settings');
    }
  });

  // Analytics & Audit Logs
  app.get('/api/admin/analytics', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    res.json(await db.getAnalyticsSummary());
  }));

  app.get('/api/admin/audit-logs', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    res.json(await db.getAuditLogs());
  }));

  // ==================== FINANCE & EXPENSES ENDPOINTS ====================
  // 1. Financial Overview Summary
  app.get('/api/admin/finance/overview', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const timeRange = (req.query.timeRange as string) || 'all';
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;
      const overview = await db.getFinanceOverview(timeRange, startDate, endDate);
      res.json(overview);
    } catch (err) {
      console.error('Error fetching financial overview:', err);
      sendOperationError(res, err, 'Failed to calculate financial overview');
    }
  });

  // 2. Financial Analytics Charts Data
  app.get('/api/admin/finance/analytics', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const timeRange = (req.query.timeRange as string) || 'this_year';
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;
      const analytics = await db.getFinanceAnalytics(timeRange, startDate, endDate);
      res.json(analytics);
    } catch (err) {
      console.error('Error fetching financial analytics:', err);
      sendOperationError(res, err, 'Failed to compute financial analytics');
    }
  });

  // 3. Unified Financial Transactions Ledger
  app.get('/api/admin/finance/transactions', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const search = req.query.search as string;
      const type = req.query.type as string;
      const status = req.query.status as string;
      const timeRange = req.query.timeRange as string;
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;

      const transactions = await db.getFinancialTransactions({
        search,
        type,
        status,
        timeRange,
        startDate,
        endDate,
        limit
      });
      res.json(transactions);
    } catch (err) {
      console.error('Error fetching financial transactions:', err);
      sendOperationError(res, err, 'Failed to retrieve transaction ledger');
    }
  });

  // 4. Expenses CRUD
  app.get('/api/admin/expenses', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const category = req.query.category as string;
      const search = req.query.search as string;
      const timeRange = req.query.timeRange as string;
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;
      const paymentMethod = req.query.paymentMethod as string;

      const expenses = await db.getExpenses({
        category,
        search,
        timeRange,
        startDate,
        endDate,
        paymentMethod
      });
      res.json(expenses);
    } catch (err) {
      console.error('Error fetching expenses:', err);
      sendOperationError(res, err, 'Failed to retrieve expenses');
    }
  });

  app.post('/api/admin/expenses', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { amount, description, category, date, paymentMethod, receiptRef, notes } = req.body;

      if (amount === undefined || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
        res.status(400).json({ error: 'Validation error: A valid positive expense amount is required.' });
        return;
      }
      if (!description || typeof description !== 'string' || !description.trim()) {
        res.status(400).json({ error: 'Validation error: Expense description is required.' });
        return;
      }

      const expense = await db.createExpense(
        {
          amount: Number(amount),
          description: description.trim(),
          category: category || 'Equipment',
          date: date || new Date().toISOString().split('T')[0],
          paymentMethod: paymentMethod || 'Mobile Money',
          receiptRef,
          notes
        },
        req.adminUser!.username
      );

      res.status(201).json(expense);
    } catch (err) {
      console.error('Error creating expense:', err);
      sendOperationError(res, err, 'Failed to create expense entry');
    }
  });

  app.post('/api/admin/expenses/:id/adjustments', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const adjustment = await db.createExpenseAdjustment(req.params.id, {
        amount: req.body.amount,
        date: req.body.date,
        reason: req.body.reason,
        paymentMethod: req.body.paymentMethod,
        reference: req.body.reference,
        notes: req.body.notes,
        idempotencyKey: req.body.idempotencyKey
      }, req.adminUser!.username);
      res.status(201).json(adjustment);
    } catch (err) {
      sendOperationError(res, err, 'Failed to record expense adjustment');
    }
  });

  app.get('/api/admin/expenses/:id/adjustments', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const adjustments = (await db.getExpenseAdjustments()).filter(item => item.expenseId === req.params.id);
    res.json(adjustments);
  }));

  app.get('/api/admin/expenses/:id', requireAdminAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const expense = await db.getExpenseById(req.params.id);
    if (!expense) {
      res.status(404).json({ error: 'Expense record not found' });
      return;
    }
    res.json(expense);
  }));

  app.put('/api/admin/expenses/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { amount, description, category, date, paymentMethod, receiptRef, notes } = req.body;

      if (amount !== undefined && (!Number.isFinite(Number(amount)) || Number(amount) <= 0)) {
        res.status(400).json({ error: 'Validation error: Expense amount must be a positive number.' });
        return;
      }

      const updated = await db.updateExpense(
        req.params.id,
        {
          amount: amount !== undefined ? Number(amount) : undefined,
          description: description !== undefined ? description.trim() : undefined,
          category,
          date,
          paymentMethod,
          receiptRef,
          notes
        },
        req.adminUser!.username
      );

      if (!updated) {
        res.status(404).json({ error: 'Expense record not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      console.error('Error updating expense:', err);
      sendOperationError(res, err, 'Failed to update expense entry');
    }
  });

  app.patch('/api/admin/expenses/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await db.updateExpense(req.params.id, req.body, req.adminUser!.username);
      if (!updated) {
        res.status(404).json({ error: 'Expense record not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      console.error('Error updating expense:', err);
      sendOperationError(res, err, 'Failed to update expense entry');
    }
  });

  app.delete('/api/admin/expenses/:id', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const success = await db.deleteExpense(req.params.id, req.adminUser!.username);
      if (!success) {
        res.status(404).json({ error: 'Expense record not found' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      console.error('Error deleting expense:', err);
      sendOperationError(res, err, 'Failed to delete expense entry');
    }
  });

  // ==================== CURRENCY CONVERSION ENDPOINTS ====================
  // Get live exchange rates status for all supported currencies to GHS
  app.get('/api/admin/currency/rates', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const base = req.query.base as string;
      if (base) {
        const rateInfo = await getLiveRateToGHS(base);
        res.json(rateInfo);
        return;
      }
      const allRates = await getAllRatesToGHS();
      res.json({
        targetCurrency: 'GHS',
        targetSymbol: 'GH₵',
        supportedCurrencies: SUPPORTED_CURRENCIES,
        ...allRates
      });
    } catch (err: any) {
      console.error('Error fetching currency rates:', err);
      res.status(500).json({ error: 'Failed to retrieve currency exchange rates.' });
    }
  });

  // Perform a currency conversion to GHS (Server-authoritative calculation)
  app.post('/api/admin/currency/convert', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { amount, fromCurrency, manualRate, note } = req.body;

      const numAmount = Number(amount);
      if (isNaN(numAmount) || numAmount <= 0) {
        res.status(400).json({ error: 'Validation failed: A valid positive amount is required.' });
        return;
      }

      const currencyCode = String(fromCurrency || 'GHS').toUpperCase().trim();
      if (!currencyCode) {
        res.status(400).json({ error: 'Validation failed: Source currency is required.' });
        return;
      }

      let rate = 1.0;
      let rateType: 'live' | 'manual' | 'manual-flagged' = 'live';
      let provider = 'Bank of Ghana (Parity)';
      let convertedAt = new Date().toISOString();
      let deviationWarning: string | undefined = undefined;

      if (currencyCode === 'GHS') {
        rate = 1.0;
        rateType = 'live';
        provider = 'Bank of Ghana (Parity)';
      } else if (manualRate !== undefined && manualRate !== null && Number(manualRate) > 0) {
        // Manual rate override specified by authorized admin
        rate = Number(manualRate);
        rateType = 'manual';
        provider = 'Manual Admin Override';

        // Check deviation against live market reference rate
        try {
          const liveInfo = await getLiveRateToGHS(currencyCode);
          if (liveInfo.success && liveInfo.rate && liveInfo.rate > 0) {
            const deviationCheck = checkRateDeviation(rate, liveInfo.rate);
            if (deviationCheck.isFlagged) {
              rateType = 'manual-flagged';
              deviationWarning = deviationCheck.warning;
            }
          }
        } catch {
          // Graceful fallback if live provider unavailable
        }
      } else {
        // Live rate request from external provider
        const liveInfo = await getLiveRateToGHS(currencyCode);
        if (!liveInfo.success || !liveInfo.rate || liveInfo.rate <= 0) {
          res.status(503).json({
            success: false,
            error: 'Exchange rate unavailable. Please retry or enter a manual exchange rate.',
            isLive: false,
            baseCurrency: currencyCode,
            targetCurrency: 'GHS'
          });
          return;
        }

        rate = liveInfo.rate;
        rateType = 'live';
        provider = liveInfo.provider;
        convertedAt = liveInfo.lastUpdated;
      }

      // Calculate precise conversion in integer pesewas
      const { ghsAmount } = calculateGHSConversion(numAmount, rate);

      const combinedNote = [
        note ? String(note).slice(0, 200) : '',
        deviationWarning ? `[WARNING: ${deviationWarning}]` : ''
      ].filter(Boolean).join(' ') || undefined;

      // Save conversion history record
      const record = await db.addConversionRecord(
        {
          originalAmount: numAmount,
          originalCurrency: currencyCode,
          exchangeRate: rate,
          convertedAmount: ghsAmount,
          convertedCurrency: 'GHS',
          rateType,
          provider,
          convertedAt,
          note: combinedNote
        },
        req.adminUser!.username
      );

      res.json({
        success: true,
        conversion: record,
        formattedOriginal: `${currencyCode} ${numAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        formattedGHS: `GH₵${ghsAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        flagged: rateType === 'manual-flagged',
        warning: deviationWarning
      });
    } catch (err: any) {
      console.error('Error converting currency:', err);
      sendStorageAwareError(res, err, 'Server error processing currency conversion.');
    }
  });

  // Get conversion history
  app.get('/api/admin/currency/history', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const history = await db.getConversionHistory(50);
      res.json(history);
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to retrieve conversion history.');
    }
  });

  // Clear conversion history
  app.post('/api/admin/currency/history/clear', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
    try {
      await db.clearConversionHistory(req.adminUser!.username);
      res.json({ success: true, message: 'Conversion history cleared.' });
    } catch (err) {
      sendStorageAwareError(res, err, 'Failed to clear conversion history.');
    }
  });

  // ==================== FRONTEND DELIVERY DIAGNOSTICS ====================
  // Temporary staging-safe diagnostics: confirm the exact built entry point and
  // assets present in the container, and record browser requests for static files.
  app.get('/api/diagnostics/frontend', (_req, res) => {
    try {
      const distPath = path.join(process.cwd(), 'dist');
      const indexPath = path.join(distPath, 'index.html');
      if (!fs.existsSync(indexPath)) {
        res.status(503).json({ status: 'missing', indexHtml: false, assets: [] });
        return;
      }

      const html = fs.readFileSync(indexPath, 'utf8');
      const assetPaths = Array.from(new Set(
        html.match(/(?:src|href)=["'](\/assets\/[^"']+)["']/g) || []
      )).map((attribute) => attribute.replace(/^(?:src|href)=["']|["']$/g, ''));

      const assets = assetPaths.map((assetPath) => {
        const diskPath = path.resolve(distPath, assetPath.slice(1));
        const insideDist = diskPath.startsWith(distPath + path.sep);
        const exists = insideDist && fs.existsSync(diskPath) && fs.statSync(diskPath).isFile();
        return {
          path: assetPath,
          exists,
          bytes: exists ? fs.statSync(diskPath).size : 0
        };
      });

      res.json({
        status: assets.every((asset) => asset.exists) ? 'ok' : 'degraded',
        indexHtml: true,
        htmlBytes: Buffer.byteLength(html),
        rootMountPresent: html.includes('id="root"'),
        assets
      });
    } catch (error) {
      console.error('[FRONTEND DIAGNOSTICS] Failed:', error);
      res.status(500).json({ status: 'error' });
    }
  });

  // Log browser delivery outcomes for the entry point and Vite-generated assets.
  app.use((req, res, next) => {
    if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html' || req.path.startsWith('/assets/'))) {
      res.on('finish', () => {
        console.log(`[FRONTEND DELIVERY] ${req.method} ${req.path} -> ${res.statusCode} content-type=${res.getHeader('content-type') || 'unset'}`);
      });
    }
    next();
  });

  // ==================== API 404 GUARD ====================
  // Ensure unhandled /api/* routes return structured JSON rather than falling through to frontend HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: 'API_ENDPOINT_NOT_FOUND',
      message: `The requested endpoint ${req.method} ${req.path} does not exist.`
    });
  });

  // ==================== VITE & STATIC SERVING ====================
  if (process.env.NODE_ENV !== 'production' && process.env.SERVE_BUILT_FRONTEND !== 'true') {
    const vite = await createViteServer({
      server: { middlewareMode: true, host: '0.0.0.0', port: 3000 },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    const indexPath = path.join(distPath, 'index.html');

    if (!fs.existsSync(indexPath)) {
      console.warn(`[NINETIES SHOTS] [STARTUP WARNING] Production frontend build not found at: ${indexPath}`);
    }

    // Serve static files from dist directory with fine-grained caching
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        // Enforce no-cache on the entry point HTML to prevent stale bundle references
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        } else if (filePath.includes(path.sep + 'assets' + path.sep) || filePath.includes('/assets/')) {
          // Content-hashed assets can be safely cached
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    }));

    // Never expose server-side bundles or source maps through the public static/SPA routes.
    app.get(['/server.cjs', '/server.cjs.map'], (_req, res) => {
      res.status(404).type('text/plain').send('Not found');
    });

    // Asset 404 Protection:
    // Any request to /assets/* that did not match a real file in dist/assets must return HTTP 404.
    // They must NEVER fall through to index.html (preventing MIME type rejection: text/html instead of JS).
    app.all('/assets/*', (req, res) => {
      res.status(404).type('text/plain').send('Asset not found');
    });

    // SPA catch-all for all application routes (e.g. /, /portfolio, /contact, /admin)
    app.get('*', (req, res) => {
      if (fs.existsSync(indexPath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
      } else {
        res.status(503).send('NINETIES SHOTS production build is initializing. Please refresh in a moment.');
      }
    });
  }

  // Express 4 does not forward rejected async route promises automatically.
  // Route handlers wrapped with asyncRoute reach this storage-aware error boundary.
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    sendStorageAwareError(res, err, 'Internal server error');
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[NINETIES SHOTS] HTTP listener bound on 0.0.0.0:${PORT}`);
    console.log('[NINETIES SHOTS] Durable storage initialization is running after port binding.');
  });

  // Initialize persistence only after the listener is bound. This prevents slow
  // Firestore reads/seeding from leaving Render with no detectable open port.
  void db.init().then(async () => {
    databaseReady = true;
    const dbHealthy = await db.isHealthy();
    console.log(`[NINETIES SHOTS] Subsystem status: Environment=${process.env.NODE_ENV || 'development'}, Database=${dbHealthy ? 'OK' : 'DEGRADED'}`);
    console.log('[NINETIES SHOTS] Durable storage initialization completed.');
  }).catch((err: any) => {
    console.error('[NINETIES SHOTS] [STARTUP FAILURE] Database initialization failed:', err?.message || err);
    // Preserve fail-closed production behavior: never serve data-dependent APIs
    // when durable storage has failed to initialize.
    if (process.env.NODE_ENV === 'production' || (process.env.NODE_ENV === 'test' && process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST === 'true')) {
      process.exit(1);
    }
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[NINETIES SHOTS] [FATAL] Port ${PORT} is already in use. Cannot bind.`);
    } else {
      console.error('[NINETIES SHOTS] [FATAL] Server listener error:', err);
    }
    process.exit(1);
  });
}

// A process that has suffered an uncaught exception or unhandled rejection may
// be in an undefined state. Log the failure and terminate so the host supervisor
// can restart a clean process; never continue serving requests in that state.
process.on('uncaughtException', (err) => {
  console.error('[NINETIES SHOTS] [UNCAUGHT EXCEPTION] Fatal; terminating process:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[NINETIES SHOTS] [UNHANDLED REJECTION] Fatal; terminating process:', reason);
  process.exit(1);
});

startServer().catch((err) => {
  console.error('[NINETIES SHOTS] [FATAL STARTUP FAILURE]:', err);
  process.exit(1);
});
