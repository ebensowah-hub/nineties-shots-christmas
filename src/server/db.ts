import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import * as adminApp from 'firebase-admin/app';
import { deleteStorageImage } from './storageService';
import {
  getFirestore,
  Firestore,
  DocumentReference,
  CollectionReference,
  WriteBatch
} from 'firebase-admin/firestore';

import {
  Inquiry,
  InquiryFormData,
  Booking,
  Client,
  AdminUser,
  AuditLog,
  AnalyticsEvent,
  DashboardStats,
  PortfolioItem,
  ServiceItem,
  SiteConfig,
  InquiryStatus,
  BookingStatus,
  PaymentStatus,
  CurrencyConversionRecord,
  Expense,
  ExpenseCategory,
  FinanceOverviewStats,
  FinancialTransaction,
  FinanceAnalyticsData,
  FinancialEvent,
  ExpenseAdjustment,
  BookingQuoteAmendment
} from '../types';
import { portfolioItems as defaultPortfolioItems, heroImage as defaultHero, photographerPortrait as defaultPortrait } from '../data/portfolioData';
import { servicesData as defaultServices } from '../data/servicesData';
import { siteConfig as defaultSiteConfig } from '../data/siteConfig';

export interface StoredAdminUser extends AdminUser {
  passwordHash: string;
  mustChangePassword?: boolean;
}

export interface Session {
  id: string;
  userId: string;
  username: string;
  createdAt: string;
  expiresAt: string;
}

export interface DatabaseSchema {
  adminUsers: StoredAdminUser[];
  sessions: Session[];
  inquiries: Inquiry[];
  bookings: Booking[];
  clients: Client[];
  expenses: Expense[];
  portfolio: (PortfolioItem & { isHero?: boolean; isPublished: boolean; order: number })[];
  services: (ServiceItem & { isEnabled: boolean; order: number; quoteRangeText?: string })[];
  settings: {
    brandName: string;
    tagline: string;
    phone: string;
    whatsappNumber: string;
    whatsappDefaultMessage: string;
    email: string;
    location: string;
    availabilityNotice: string;
    heroImage: string;
    heroAlt: string;
    photographerPortrait: string;
    photographerPortraitAlt: string;
    socials: { platform: 'instagram' | 'tiktok' | 'x' | 'facebook' | 'whatsapp' | 'behance'; label: string; url: string }[];
  };
  analyticsEvents: AnalyticsEvent[];
  auditLogs: AuditLog[];
  conversionHistory: CurrencyConversionRecord[];
}

function isStrictStorageMode(): boolean {
  return process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV === 'test' && process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST === 'true');
}

function sanitizeForFirestore<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => item === undefined ? null : sanitizeForFirestore(item)) as T;
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child !== undefined) result[key] = sanitizeForFirestore(child);
  }
  return result as T;
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateReference(prefix: string = 'NS'): string {
  const randomNum = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}-${randomNum}`;
}

function roundNonNegativeMoney(value: unknown, fieldName: string, defaultValue: number = 0): number {
  if (value === undefined || value === null || value === '') return defaultValue;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) {
    const error: any = new Error(fieldName + ' must be a finite, non-negative amount.');
    error.code = 'INVALID_FINANCIAL_VALUE';
    throw error;
  }
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function normalizeExchangeRate(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1_000_000_000) {
    const error: any = new Error('Exchange rate must be a finite positive number no greater than 1,000,000,000.');
    error.code = 'INVALID_FINANCIAL_VALUE';
    throw error;
  }
  return Math.round(rate * 10000) / 10000;
}

function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function resolveClientIdentityMatch(docs: any[], email: string, phone: string): any | null {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
  const emailMatches = cleanEmail ? docs.filter((doc: any) => {
    const candidate = doc.data() as Client;
    return (candidate.email || '').trim().toLowerCase() === cleanEmail;
  }) : [];
  const phoneMatches = cleanPhone ? docs.filter((doc: any) => {
    const candidate = doc.data() as Client;
    return (candidate.phone || '').replace(/[^0-9]/g, '') === cleanPhone;
  }) : [];
  const matches = new Map<string, any>();
  [...emailMatches, ...phoneMatches].forEach((doc: any) => matches.set(doc.id, doc));
  if (matches.size > 1) {
    const error: any = new Error('Client email and phone match different existing client records. Review the client records before proceeding; no records were merged or changed.');
    error.code = 'CLIENT_IDENTITY_CONFLICT';
    throw error;
  }
  return matches.values().next().value || null;
}

function assertClientIdentityAvailable(docs: any[], email: string, phone: string): void {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
  const conflict = docs.find((doc: any) => {
    const candidate = doc.data() as Client;
    const emailMatches = Boolean(cleanEmail) && (candidate.email || '').trim().toLowerCase() === cleanEmail;
    const phoneMatches = Boolean(cleanPhone) && (candidate.phone || '').replace(/[^0-9]/g, '') === cleanPhone;
    return emailMatches || phoneMatches;
  });
  if (conflict) {
    const error: any = new Error('This email address or phone number already belongs to another client. Review the client records before changing this profile.');
    error.code = 'CLIENT_IDENTITY_CONFLICT';
    throw error;
  }
}

function assertNoFinancialHistoryRegression(previous: Booking, next: Booking): void {
  const oldValues = [previous.depositAmount, previous.additionalPayment, previous.finalPayment, previous.refundAmount].map(v => roundNonNegativeMoney(v, 'Existing financial amount'));
  const newValues = [next.depositAmount, next.additionalPayment, next.finalPayment, next.refundAmount].map(v => roundNonNegativeMoney(v, 'Updated financial amount'));
  const oldQuote = roundNonNegativeMoney(previous.quoteAmount, 'Existing quote amount');
  const newQuote = roundNonNegativeMoney(next.quoteAmount, 'Quote amount');
  const hasHistory = oldValues.some(v => v > 0) || Number(previous.totalPaid || 0) > 0 || ['Paid', 'Partially Paid', 'Deposit Paid', 'Refunded'].includes(previous.paymentStatus);
  if (hasHistory && oldQuote !== newQuote) {
    const error: any = new Error('A booking quote cannot be changed after payment or refund history exists.');
    error.code = 'FINANCIAL_RECORD_LOCKED';
    throw error;
  }
  for (let i = 0; i < oldValues.length; i++) {
    if (newValues[i] < oldValues[i]) {
      const error: any = new Error('Recorded payment and refund amounts cannot be reduced or erased. Record an auditable adjustment instead.');
      error.code = 'FINANCIAL_RECORD_LOCKED';
      throw error;
    }
  }
}

function derivePaymentStatus(quote: number, collected: number, refund: number, deposit: number): PaymentStatus {
  const netPaid = Math.max(0, Math.round((collected - refund + Number.EPSILON) * 100) / 100);
  if (quote <= 0) return 'Not Set';
  if (refund > 0 && netPaid === 0) return 'Refunded';
  if (netPaid >= quote) return 'Paid';
  if (netPaid > 0) return netPaid === deposit ? 'Deposit Paid' : 'Partially Paid';
  return 'Unpaid';
}

export function resolveDateFilter(
  timeRange: string = 'all',
  customStart?: string,
  customEnd?: string
): { startDate?: string; endDate?: string } {
  if (timeRange === 'all') {
    return {};
  }

  const now = new Date();
  const formatYMD = (d: Date): string => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  if (timeRange === 'today') {
    const today = formatYMD(now);
    return { startDate: today, endDate: today };
  }

  if (timeRange === 'this_week') {
    const day = now.getDay();
    const diffToMonday = (day + 6) % 7;
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday);
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    return { startDate: formatYMD(monday), endDate: formatYMD(sunday) };
  }

  if (timeRange === 'this_month') {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return { startDate: formatYMD(startOfMonth), endDate: formatYMD(endOfMonth) };
  }

  if (timeRange === 'last_3_months') {
    const start3m = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return { startDate: formatYMD(start3m), endDate: formatYMD(endOfMonth) };
  }

  if (timeRange === 'this_year') {
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const endOfYear = new Date(now.getFullYear(), 11, 31);
    return { startDate: formatYMD(startOfYear), endDate: formatYMD(endOfYear) };
  }

  if (timeRange === 'custom') {
    return {
      startDate: customStart || undefined,
      endDate: customEnd || undefined
    };
  }

  return {};
}

export function isDateInRange(dateStr: string, startDate?: string, endDate?: string): boolean {
  if (!dateStr) return !startDate && !endDate;
  const dateOnly = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
  if (startDate && dateOnly < startDate) return false;
  if (endDate && dateOnly > endDate) return false;
  return true;
}

function getBookingCashMovement(
  booking: Booking,
  events: FinancialEvent[],
  startDate?: string,
  endDate?: string
): number {
  if (events.length === 0) {
    const bookingDate = booking.date || (booking.createdAt ? booking.createdAt.split('T')[0] : '');
    return isDateInRange(bookingDate, startDate, endDate) ? Number(booking.totalPaid || 0) : 0;
  }

  return events.reduce((sum, event) => {
    if (!['payment', 'refund', 'opening_balance'].includes(event.eventType)) return sum;
    const dateUnknown = Boolean(event.legacyDateUnknown) || !event.eventDate;
    const inRange = dateUnknown
      ? !startDate && !endDate
      : isDateInRange(event.eventDate!, startDate, endDate);
    if (!inRange) return sum;
    const amount = Number(event.amount || 0);
    return sum + (event.eventType === 'refund' ? -amount : amount);
  }, 0);
}

function getDefaultSettings(): DatabaseSchema['settings'] {
  return {
    brandName: defaultSiteConfig.brandName,
    tagline: defaultSiteConfig.tagline,
    phone: defaultSiteConfig.contact.phone || '020 806 6924',
    whatsappNumber: defaultSiteConfig.contact.whatsappNumber || '+233208066924',
    whatsappDefaultMessage: defaultSiteConfig.contact.whatsappDefaultMessage,
    email: defaultSiteConfig.contact.email || '',
    location: defaultSiteConfig.contact.location,
    availabilityNotice: defaultSiteConfig.contact.availabilityNotice,
    heroImage: defaultHero.url,
    heroAlt: defaultHero.alt,
    photographerPortrait: defaultPortrait.url,
    photographerPortraitAlt: defaultPortrait.alt,
    socials: defaultSiteConfig.socials
  };
}

export class Database {
  private firestore: Firestore | null = null;
  private app: adminApp.App | null = null;
  private initialized: boolean = false;
  private firestoreAvailable: boolean = true;
  private localBatchActive: boolean = false;
  private dbFilePath: string = '';
  private localStore: DatabaseSchema = {
    adminUsers: [],
    sessions: [],
    inquiries: [],
    bookings: [],
    clients: [],
    expenses: [],
    portfolio: defaultPortfolioItems.map((item, index) => ({
      ...item,
      isHero: item.image === defaultHero.url,
      isPublished: true,
      order: index
    })),
    services: defaultServices.map((service, index) => ({
      ...service,
      isEnabled: true,
      order: index,
      quoteRangeText: 'Custom Commission Scoping'
    })),
    settings: getDefaultSettings(),
    analyticsEvents: [],
    auditLogs: [],
    conversionHistory: []
  };

  constructor() {
    this.setupFirebase();
  }

  private getDbFilePath(): string {
    if (this.dbFilePath) return this.dbFilePath;
    const customPath = process.env.DB_FILE_PATH;
    if (customPath) {
      this.dbFilePath = customPath;
    } else {
      const dataDir = process.env.DATA_DIR_PATH || path.join(process.cwd(), 'data');
      this.dbFilePath = path.join(dataDir, 'ninetiesshots_db.json');
    }
    return this.dbFilePath;
  }

  private async runProductionTransaction<T>(
    operation: (transaction: any, firestore: Firestore) => Promise<T>
  ): Promise<T> {
    // Any inquiry-to-booking conversion must be atomic, including preview and
    // development environments. If Firestore is unavailable, fail closed rather
    // than creating a booking without safely claiming its source inquiry.
    if (!this.firestore || !this.firestoreAvailable) {
      const unavailable: any = new Error('Durable Firestore storage is unavailable; database operation was not committed.');
      unavailable.code = 'STORAGE_UNAVAILABLE';
      throw unavailable;
    }
    try {
      return await this.firestore.runTransaction(async (transaction) => operation(transaction, this.firestore!));
    } catch (err: any) {
      if (['INVALID_FINANCIAL_VALUE', 'DUPLICATE_CONVERSION', 'RECORD_NOT_FOUND', 'FINANCIAL_RECORD_LOCKED', 'QUOTE_AMENDMENT_REQUIRED', 'CLIENT_IDENTITY_CONFLICT', 'CLIENT_LINK_REVIEW_REQUIRED', 'IDEMPOTENCY_CONFLICT'].includes(err?.code)) {
        throw err;
      }
      console.error('[DB] Firestore transaction failure:', err?.code || 'UNKNOWN', err?.message || err);
      const unavailable: any = new Error('Firestore transaction failed; the database operation was not committed.');
      unavailable.code = 'STORAGE_UNAVAILABLE';
      throw unavailable;
    }
  }

  private buildAuditLog(
    action: string,
    adminUsername: string,
    recordType: AuditLog['recordType'],
    recordId: string | undefined,
    details: string
  ): AuditLog {
    return {
      id: 'log_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
      action,
      adminUsername,
      recordType,
      recordId: recordId || undefined,
      details,
      timestamp: new Date().toISOString()
    };
  }

  private saveLocalStore(): void {
    const filePath = this.getDbFilePath();
    const dir = path.dirname(filePath);
    const temporaryPath = path.join(
      dir,
      '.' + path.basename(filePath) + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
    );

    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Write to a sibling temporary file and atomically rename it so a crash or
      // disk-full condition cannot leave a truncated JSON database behind.
      const serialized = JSON.stringify(this.localStore, null, 2);
      fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporaryPath, filePath);
    } catch (e: any) {
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch (cleanupError: any) {
        console.error('[DB] Failed to remove incomplete local-store temp file:', cleanupError?.message || cleanupError);
      }

      console.error('[DB] Local-store persistence failed; refusing to report the write as successful:', e?.message || e);
      const unavailable: any = new Error('Local durable storage write failed; the database operation was not committed.');
      unavailable.code = 'STORAGE_UNAVAILABLE';
      throw unavailable;
    }
  }

  private loadLocalStore(): void {
    try {
      const filePath = this.getDbFilePath();
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        this.localStore = {
          ...this.localStore,
          ...parsed,
          settings: { ...this.localStore.settings, ...(parsed.settings || {}) }
        };
      }
    } catch (e: any) {
      console.warn('[DB] Failed to load local store:', e.message);
    }
  }

  private setupFirebase(): void {
    try {
      if (process.env.NODE_ENV === 'test' && process.env.DISABLE_FIRESTORE_FOR_TESTS === 'true') {
        this.firestore = null;
        this.firestoreAvailable = false;
        return;
      }
      const isStagingDeployment = process.env.DEPLOYMENT_ENV === 'staging';
      let projectId = process.env.FIREBASE_PROJECT_ID || (isStagingDeployment ? undefined : process.env.GCP_PROJECT);
      let databaseId = process.env.FIRESTORE_DATABASE_ID || '(default)';

      // A staging service must never silently inherit the Firebase project embedded
      // in the client app config or fall back to Render's ambient credentials.
      // Require an explicitly supplied, isolated project and service account.
      if (isStagingDeployment) {
        if (!process.env.FIREBASE_PROJECT_ID?.trim()) {
          throw new Error('Staging requires an explicit FIREBASE_PROJECT_ID; bundled Firebase config fallback is disabled.');
        }
        if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
          throw new Error('Staging requires an explicit FIREBASE_SERVICE_ACCOUNT_JSON; ambient credentials are disabled.');
        }
      }

      const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        try {
          const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
          if (!isStagingDeployment && !projectId && config.projectId) {
            projectId = config.projectId;
          }
          if (isStagingDeployment && config.projectId && projectId === config.projectId) {
            throw new Error('Staging FIREBASE_PROJECT_ID must be isolated from the Firebase project embedded in the client app config.');
          }
          if (!isStagingDeployment && !process.env.FIRESTORE_DATABASE_ID && config.firestoreDatabaseId) {
            databaseId = config.firestoreDatabaseId;
          }
        } catch (e) {
          if (isStagingDeployment) throw e;
          console.warn('[DB] Failed to parse firebase-applet-config.json:', e);
        }
      }

      const existingApps = adminApp.getApps();
      const defaultApp = existingApps.find((candidate) => candidate.name === '[DEFAULT]');
      if (defaultApp) {
        this.app = defaultApp;
      } else {
        const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
        if (serviceAccountJson) {
          const serviceAccount = JSON.parse(serviceAccountJson);
          if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
            throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing project_id, client_email, or private_key.');
          }
          if (projectId && serviceAccount.project_id !== projectId) {
            throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON project_id does not match FIREBASE_PROJECT_ID.');
          }
          this.app = adminApp.initializeApp({
            credential: adminApp.cert({
              projectId: serviceAccount.project_id,
              clientEmail: serviceAccount.client_email,
              privateKey: String(serviceAccount.private_key).replace(/\\n/g, '\n')
            }),
            projectId: serviceAccount.project_id
          });
        } else {
          this.app = adminApp.initializeApp({
            projectId: projectId || undefined
          });
        }
      }

      this.firestore = databaseId && databaseId !== '(default)'
        ? getFirestore(this.app, databaseId)
        : getFirestore(this.app);

      console.log(`[DB] Firebase Admin SDK initialized successfully (Project: ${projectId || 'ADC'}, Database: ${databaseId})`);
    } catch (err) {
      console.error('[DB] Failed to initialize Firebase Admin SDK connection:', err);
      this.firestore = null;
      this.firestoreAvailable = false;
    }
  }

  private getDB(): any {
    const self = this;
    const isProduction = isStrictStorageMode();
    const isOnline = self.firestore !== null && self.firestoreAvailable;
    if (isProduction && !isOnline) {
      const error: any = new Error('Durable Firestore storage is unavailable; production data operations are disabled.');
      error.code = 'STORAGE_UNAVAILABLE';
      throw error;
    }

    return {
      batch: () => {
        let realBatch: any = null;
        if (isOnline) {
          try {
            realBatch = self.firestore!.batch();
          } catch {
            realBatch = null;
          }
        }
        const operations: Array<() => Promise<unknown> | unknown> = [];

        return {
          set: (docRef: any, data: any) => {
            operations.push(() => {
              if (docRef && typeof docRef.set === 'function') {
                return docRef.set(data);
              }
            });
            if (realBatch && docRef?.__realDocRef) {
              try {
                realBatch.set(docRef.__realDocRef, data);
              } catch {
                // Ignore real batch error in fallback
              }
            }
          },
          update: (docRef: any, data: any) => {
            operations.push(() => {
              if (docRef && typeof docRef.update === 'function') {
                return docRef.update(data);
              }
            });
            if (realBatch && docRef?.__realDocRef) {
              try {
                realBatch.update(docRef.__realDocRef, data);
              } catch {
                // Ignore real batch error in fallback
              }
            }
          },
          delete: (docRef: any) => {
            operations.push(() => {
              if (docRef && typeof docRef.delete === 'function') {
                return docRef.delete();
              }
            });
            if (realBatch && docRef?.__realDocRef) {
              try {
                realBatch.delete(docRef.__realDocRef);
              } catch {
                // Ignore real batch error in fallback
              }
            }
          },
          commit: async () => {
            if (isProduction && !realBatch) {
              self.firestoreAvailable = false;
              const error: any = new Error('Durable Firestore batch is unavailable; no local-only batch was committed.');
              error.code = 'STORAGE_UNAVAILABLE';
              throw error;
            }
            if (realBatch) {
              try {
                await realBatch.commit();
              } catch (err: any) {
                self.firestoreAvailable = false;
                const error: any = new Error('Firestore batch commit failed; the operation was not accepted.');
                error.code = 'STORAGE_UNAVAILABLE';
                throw error;
              }
            }
            // Stage all non-production mirror/local writes and persist them as
            // one atomic JSON replacement. If Firestore already committed the
            // batch, a local mirror failure must not turn that durable success
            // into a reported failure.
            if (!isProduction) {
              const previousStore = self.localStore;
              self.localStore = JSON.parse(JSON.stringify(previousStore));
              self.localBatchActive = true;
              try {
                for (const op of operations) await op();
                self.localBatchActive = false;
                try {
                  self.saveLocalStore();
                } catch (localError) {
                  self.localStore = previousStore;
                  if (!realBatch) throw localError;
                  console.warn('[DB] Firestore batch committed, but its non-authoritative local mirror could not be persisted.');
                }
              } catch (error) {
                self.localBatchActive = false;
                self.localStore = previousStore;
                throw error;
              }
            }
          }
        };
      },

      collection: (colName: string) => {
        let realCol: any = null;
        if (isOnline) {
          try {
            realCol = self.firestore!.collection(colName);
          } catch {
            realCol = null;
          }
        }

        const getColList = (): any[] => {
          if (colName === 'settings') {
            return [self.localStore.settings];
          }
          const list = (self.localStore as any)[colName];
          return Array.isArray(list) ? list : [];
        };

        const setColList = (newList: any[]) => {
          if (colName !== 'settings') {
            const previousList = (self.localStore as any)[colName];
            (self.localStore as any)[colName] = newList;
            try {
              if (!self.localBatchActive) self.saveLocalStore();
            } catch (error) {
              (self.localStore as any)[colName] = previousList;
              throw error;
            }
          }
        };

        const createDocRef = (docId?: string) => {
          const id = docId || `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          let realDocRef: any = null;
          if (isOnline && realCol) {
            try {
              realDocRef = realCol.doc(id);
            } catch {
              realDocRef = null;
            }
          }

          return {
            id,
            __realDocRef: realDocRef,
            get: async () => {
              if (isOnline && realDocRef) {
                try {
                  return await realDocRef.get();
                } catch (err: any) {
                  self.firestoreAvailable = false;
                  if (isProduction) {
                    const error: any = new Error('Firestore read failed; local fallback is disabled in production.');
                    error.code = 'STORAGE_UNAVAILABLE';
                    throw error;
                  }
                  console.warn(`[DB] Firestore doc get error on ${colName}/${id} (${err.message}). Using local store in non-production mode.`);
                }
              }
              if (isProduction) {
                const error: any = new Error('Durable Firestore document reference is unavailable.');
                error.code = 'STORAGE_UNAVAILABLE';
                throw error;
              }
              if (colName === 'settings') {
                return {
                  id: 'global',
                  exists: true,
                  data: () => ({ ...self.localStore.settings })
                };
              }
              const list = getColList();
              const item = list.find((it: any) => it.id === id);
              return {
                id,
                exists: !!item,
                data: () => (item ? { ...item } : undefined)
              };
            },

            set: async (data: any) => {
              const cleanData = sanitizeForFirestore(data);
              if (isProduction) {
                if (!isOnline || !realDocRef) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Durable Firestore document reference is unavailable; write rejected.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
                try {
                  await realDocRef.set(cleanData);
                } catch (err: any) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Firestore write failed; local fallback is disabled in production.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
              }
              if (colName === 'settings') {
                const previousSettings = self.localStore.settings;
                self.localStore.settings = { ...previousSettings, ...cleanData };
                try {
                  if (!self.localBatchActive) self.saveLocalStore();
                } catch (error) {
                  self.localStore.settings = previousSettings;
                  throw error;
                }
              } else {
                const list = [...getColList()];
                const lookupKey = 'id';
                const matchVal = cleanData[lookupKey] || id;
                const idx = list.findIndex((it: any) => it[lookupKey] === matchVal);
                const toStore = { ...cleanData, [lookupKey]: matchVal };
                if (idx >= 0) list[idx] = toStore;
                else list.push(toStore);
                setColList(list);
              }
              if (!isProduction && isOnline && realDocRef) {
                try { await realDocRef.set(cleanData); }
                catch (err: any) { self.firestoreAvailable = false; }
              }
            },

            update: async (data: any) => {
              const cleanData = sanitizeForFirestore(data);
              if (isProduction) {
                if (!isOnline || !realDocRef) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Durable Firestore document reference is unavailable; update rejected.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
                try { await realDocRef.update(cleanData); }
                catch (err: any) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Firestore update failed; local fallback is disabled in production.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
              }
              if (colName === 'settings') {
                const previousSettings = self.localStore.settings;
                self.localStore.settings = { ...previousSettings, ...cleanData };
                try {
                  if (!self.localBatchActive) self.saveLocalStore();
                } catch (error) {
                  self.localStore.settings = previousSettings;
                  throw error;
                }
              } else {
                const list = [...getColList()];
                const lookupKey = 'id';
                const idx = list.findIndex((it: any) => it[lookupKey] === id);
                if (idx >= 0) {
                  list[idx] = { ...list[idx], ...cleanData };
                  setColList(list);
                }
              }
              if (!isProduction && isOnline && realDocRef) {
                try { await realDocRef.update(cleanData); }
                catch (err: any) { self.firestoreAvailable = false; }
              }
            },

            delete: async () => {
              if (isProduction) {
                if (!isOnline || !realDocRef) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Durable Firestore document reference is unavailable; delete rejected.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
                try { await realDocRef.delete(); }
                catch (err: any) {
                  self.firestoreAvailable = false;
                  const error: any = new Error('Firestore delete failed; local fallback is disabled in production.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
              }
              if (colName !== 'settings') {
                const list = getColList();
                const lookupKey = 'id';
                setColList(list.filter((it: any) => it[lookupKey] !== id));
              }
              if (!isProduction && isOnline && realDocRef) {
                try { await realDocRef.delete(); }
                catch (err: any) { self.firestoreAvailable = false; }
              }
            }
          };
        };

        return {
          get: async () => {
            if (isOnline && realCol) {
              try { return await realCol.get(); }
              catch (err: any) {
                self.firestoreAvailable = false;
                if (isProduction) {
                  const error: any = new Error('Firestore query failed; local fallback is disabled in production.');
                  error.code = 'STORAGE_UNAVAILABLE';
                  throw error;
                }
                console.warn(`[DB] Firestore query error on ${colName} (${err.message}). Using local store in non-production mode.`);
              }
            }
            if (isProduction) {
              const error: any = new Error('Durable Firestore collection is unavailable.');
              error.code = 'STORAGE_UNAVAILABLE';
              throw error;
            }
            const list = getColList();
            return {
              empty: list.length === 0,
              docs: list.map((item: any) => {
                const docId = item.id || (colName === 'settings' ? 'global' : 'item');
                return {
                  id: docId,
                  exists: true,
                  data: () => ({ ...item }),
                  ref: createDocRef(docId)
                };
              })
            };
          },

          doc: (docId?: string) => createDocRef(docId)
        };
      }
    };
  }

  public async init(): Promise<void> {
    if (this.initialized) return;

    // Local JSON is a development fallback only. In strict Firestore mode it
    // must never be a startup dependency: an unwritable DB_FILE_PATH must not
    // prevent the durable Firestore service from starting.
    this.loadLocalStore();
    const persistBootstrapStore = () => {
      if (!isStrictStorageMode()) this.saveLocalStore();
    };

    // Remove legacy sessions that stored bearer tokens in plaintext. Their tokens
    // are no longer accepted because validation now looks up SHA-256 document IDs.
    const legacyLocalSessions = this.localStore.sessions.filter((session: any) => Boolean(session?.token));
    if (legacyLocalSessions.length > 0) {
      this.localStore.sessions = this.localStore.sessions.filter((session: any) => !session?.token);
      if (!isStrictStorageMode()) persistBootstrapStore();
    }

    // Verify admin accounts in local store
    const envResetPassword = process.env.ADMIN_RESET_PASSWORD?.trim();
    const envInitialPassword = process.env.ADMIN_INITIAL_PASSWORD?.trim();
    const configuredInitialPassword = envResetPassword || envInitialPassword;
    const envAdminUsername = (process.env.ADMIN_USERNAME?.trim() || 'admin').toLowerCase();

    if (this.localStore.adminUsers.length === 0) {
      console.log('[DB] Generating initial administrator account...');
      let plainPassword = '';
      let generated = false;

      if (configuredInitialPassword && configuredInitialPassword.length >= 8) {
        plainPassword = configuredInitialPassword;
      } else {
        plainPassword = `NS-${crypto.randomBytes(6).toString('hex')}`;
        generated = true;
      }

      const salt = bcrypt.genSaltSync(10);
      const defaultPasswordHash = bcrypt.hashSync(plainPassword, salt);

      if (generated) {
        // Never print generated credentials. Configure ADMIN_INITIAL_PASSWORD
        // or ADMIN_RESET_PASSWORD through the hosting provider's secret store
        // before enabling administrator access.
        console.warn('[NINETIES SHOTS] An initial administrator was provisioned with a generated credential. For secure access, set ADMIN_INITIAL_PASSWORD or ADMIN_RESET_PASSWORD in the hosting secret store; credentials are never written to logs.');
      }

      const initialAdmin: StoredAdminUser = {
        id: 'admin_1',
        username: envAdminUsername,
        name: 'Nineties Shots Admin',
        role: 'owner',
        passwordHash: defaultPasswordHash,
        mustChangePassword: true,
        createdAt: new Date().toISOString()
      };

      this.localStore.adminUsers = [initialAdmin];
      if (!isStrictStorageMode()) persistBootstrapStore();
    } else if (envResetPassword && envResetPassword.length >= 8) {
      const targetAdmin = this.localStore.adminUsers.find(a => a.username.toLowerCase() === envAdminUsername);
      if (targetAdmin && !bcrypt.compareSync(envResetPassword, targetAdmin.passwordHash)) {
        const salt = bcrypt.genSaltSync(10);
        targetAdmin.passwordHash = bcrypt.hashSync(envResetPassword, salt);
        targetAdmin.mustChangePassword = true;
        if (!isStrictStorageMode()) persistBootstrapStore();
        console.log(`[NINETIES SHOTS] Admin password for "${targetAdmin.username}" securely updated via environment configuration.`);
      }
    }

    // Persist default structure locally so local state is guaranteed ready
    if (!isStrictStorageMode()) persistBootstrapStore();

    // If Firestore is configured, attempt seeding and synchronizing
    if (this.firestore) {
      try {
        const realDb = this.firestore;

        // 1. Verify and provision initial settings if missing
        const settingsRef = realDb.collection('settings').doc('global');
        const settingsSnap = await settingsRef.get();
        if (!settingsSnap.exists) {
          console.log('[DB] Seeding default settings into Firestore...');
          await settingsRef.set(sanitizeForFirestore(this.localStore.settings));
        }

        // 2. Verify admin accounts in Firestore
        const adminCol = realDb.collection('adminUsers');
        const adminSnaps = await adminCol.get();
        if (adminSnaps.empty) {
          if (isStrictStorageMode() && (!configuredInitialPassword || configuredInitialPassword.length < 8)) {
            throw new Error('Production administrator provisioning requires ADMIN_INITIAL_PASSWORD or ADMIN_RESET_PASSWORD (minimum 8 characters) in the hosting secret store.');
          }
          if (isStrictStorageMode()) {
            const passwordHash = bcrypt.hashSync(configuredInitialPassword!, bcrypt.genSaltSync(10));
            this.localStore.adminUsers = [{
              id: 'admin_1',
              username: envAdminUsername,
              name: 'Nineties Shots Admin',
              role: 'owner',
              passwordHash,
              mustChangePassword: true,
              createdAt: new Date().toISOString()
            }];
            if (!isStrictStorageMode()) persistBootstrapStore();
          }
          console.log('[DB] Seeding administrator account into Firestore...');
          for (const a of this.localStore.adminUsers) {
            await adminCol.doc(a.id).set(sanitizeForFirestore(a));
          }
        } else if (envResetPassword && envResetPassword.length >= 8) {
          const target = adminSnaps.docs.find((doc) => String(doc.data().username || '').toLowerCase() === envAdminUsername);
          if (!target) {
            throw new Error('ADMIN_RESET_PASSWORD was supplied, but ADMIN_USERNAME does not match an existing administrator. No account was changed.');
          }
          const resetFingerprint = crypto.createHash('sha256').update(envResetPassword).digest('hex');
          const resetMarkerRef = realDb.collection('systemConfig').doc('adminPasswordReset');
          await realDb.runTransaction(async (transaction) => {
            const [latestAdminSnap, resetMarkerSnap] = await Promise.all([
              transaction.get(target.ref),
              transaction.get(resetMarkerRef)
            ]);
            if (resetMarkerSnap.exists && resetMarkerSnap.data()?.secretFingerprint === resetFingerprint) return;
            if (!latestAdminSnap.exists) {
              throw new Error('Configured administrator disappeared during password reset.');
            }
            const latestAdmin = latestAdminSnap.data() as StoredAdminUser;
            const needsPasswordChange = !bcrypt.compareSync(envResetPassword, latestAdmin.passwordHash);
            let sessions: any = null;
            if (needsPasswordChange) sessions = await transaction.get(realDb.collection('sessions'));
            if (needsPasswordChange) {
              const passwordHash = bcrypt.hashSync(envResetPassword, bcrypt.genSaltSync(10));
              const audit = this.buildAuditLog(
                'Admin Password Reset', latestAdmin.username, 'auth', latestAdmin.id,
                'One-time configured startup password reset applied; existing administrator sessions invalidated'
              );
              transaction.update(target.ref, { passwordHash, mustChangePassword: true });
              sessions.docs
                .filter((doc: any) => doc.data().userId === latestAdmin.id)
                .forEach((doc: any) => transaction.delete(doc.ref));
              transaction.set(realDb.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
            }
            transaction.set(resetMarkerRef, {
              secretFingerprint: resetFingerprint,
              appliedAt: new Date().toISOString()
            });
          });
          console.log('[DB] One-time administrator reset configuration processed; repeat startups will not reapply the same secret.');
        }

        // 3. Seed portfolio if collection is completely empty
        const portfolioCol = realDb.collection('portfolio');
        const portfolioSnaps = await portfolioCol.get();
        if (portfolioSnaps.empty) {
          console.log('[DB] Seeding default portfolio into Firestore...');
          const batch = realDb.batch();
          this.localStore.portfolio.forEach((item) => {
            const docRef = portfolioCol.doc(item.id);
            batch.set(docRef, sanitizeForFirestore(item));
          });
          await batch.commit();
        }

        // 4. Seed services if collection is completely empty
        const servicesCol = realDb.collection('services');
        const servicesSnaps = await servicesCol.get();
        if (servicesSnaps.empty) {
          console.log('[DB] Seeding default services into Firestore...');
          const batch = realDb.batch();
          this.localStore.services.forEach((service) => {
            const docRef = servicesCol.doc(service.id);
            batch.set(docRef, sanitizeForFirestore(service));
          });
          await batch.commit();
        }

        // Remove legacy Firestore session documents containing plaintext bearer tokens.
        // Chunk deletes below Firestore's 500-write batch ceiling; hashed sessions are untouched.
        const sessionsCollection = realDb.collection('sessions');
        const legacySessionDocs = (await sessionsCollection.get()).docs
          .filter((doc: any) => Object.prototype.hasOwnProperty.call(doc.data() || {}, 'token'));
        for (let offset = 0; offset < legacySessionDocs.length; offset += 400) {
          const batch = realDb.batch();
          legacySessionDocs.slice(offset, offset + 400).forEach((doc: any) => batch.delete(doc.ref));
          await batch.commit();
        }

        this.firestoreAvailable = true;
        console.log('[DB] Firestore initialized and synchronized successfully.');
      } catch (err: any) {
        this.firestoreAvailable = false;
        console.error(`[DB] Firestore initialization or seeding failed: ${err.message}`);
        if (isStrictStorageMode()) throw err;
        console.warn('[DB] Local-store fallback is restricted to non-production environments.');
      }
    } else {
      this.firestoreAvailable = false;
    }

    if (isStrictStorageMode() && (!this.firestore || !this.firestoreAvailable)) {
      throw new Error('Production startup blocked: durable Firestore storage is unavailable. Configure and verify Firebase Admin credentials and IAM before serving traffic.');
    }

    this.initialized = true;
  }

  public async isHealthy(): Promise<boolean> {
    if (this.firestore && this.firestoreAvailable) {
      try {
        const settingsRef = this.firestore.collection('settings').doc('global');
        const snap = await settingsRef.get();
        if (snap.exists) return true;
      } catch (err: any) {
        console.warn('[DB] Health check error (falling back to local store health):', err.message);
        this.firestoreAvailable = false;
      }
    }
    return !isStrictStorageMode() && this.initialized && this.localStore.portfolio.length > 0;
  }

  // ==================== AUTH & SESSION MANAGEMENT ====================
  public async authenticateAdmin(
    username: string,
    plainPassword: string
  ): Promise<{ success: boolean; user?: AdminUser; token?: string; error?: string }> {
    if (isStrictStorageMode()) {
      const token = crypto.randomBytes(32).toString('hex');
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      return this.runProductionTransaction(async (transaction, firestore) => {
        const adminSnaps = await transaction.get(firestore.collection('adminUsers'));
        const adminDoc = adminSnaps.docs.find((doc: any) =>
          String(doc.data().username || '').toLowerCase() === username.trim().toLowerCase()
        );
        if (!adminDoc) return { success: false, error: 'Invalid credentials' };
        const admin = adminDoc.data() as StoredAdminUser;
        if (!bcrypt.compareSync(plainPassword, admin.passwordHash)) {
          return { success: false, error: 'Invalid credentials' };
        }
        const session: Session = { id: hashSessionToken(token), userId: admin.id, username: admin.username, createdAt, expiresAt };
        const audit = this.buildAuditLog('Admin Login', admin.username, 'auth', admin.id, 'Successful administrator login');
        transaction.set(firestore.collection('sessions').doc(session.id), sanitizeForFirestore(session));
        transaction.update(adminDoc.ref, { lastLoginAt: createdAt });
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        const { passwordHash: _, ...safeUser } = admin;
        return {
          success: true,
          user: { ...safeUser, mustChangePassword: Boolean(admin.mustChangePassword) },
          token
        };
      });
    }
    const db = this.getDB();
    const adminSnaps = await db.collection('adminUsers').get();
    const admins = adminSnaps.docs.map(d => d.data() as StoredAdminUser);
    let admin = admins.find(u => u.username.toLowerCase() === username.trim().toLowerCase());

    if (!admin) {
      return { success: false, error: 'Invalid credentials' };
    }

    const isMatch = bcrypt.compareSync(plainPassword, admin.passwordHash);
    if (!isMatch) {
      return { success: false, error: 'Invalid credentials' };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const session: Session = {
      id: hashSessionToken(token),
      userId: admin.id,
      username: admin.username,
      createdAt: new Date().toISOString(),
      expiresAt
    };

    await db.collection('sessions').doc(session.id).set(sanitizeForFirestore(session));
    await db.collection('adminUsers').doc(admin.id).update({ lastLoginAt: new Date().toISOString() });

    await this.addAuditLog('Admin Login', admin.username, 'auth', admin.id, 'Successful administrator login');

    const { passwordHash: _, ...safeUser } = admin;
    return {
      success: true,
      user: {
        ...safeUser,
        mustChangePassword: Boolean(admin.mustChangePassword)
      },
      token
    };
  }

  public async validateSession(token: string): Promise<AdminUser | null> {
    if (!token) return null;
    try {
      const db = this.getDB();
      const sessionRef = db.collection('sessions').doc(hashSessionToken(token));
      const sessionSnap = await sessionRef.get();
      if (!sessionSnap.exists) return null;

      const session = sessionSnap.data() as Partial<Session> | undefined;
      const expiresAtMs = typeof session?.expiresAt === 'string'
        ? Date.parse(session.expiresAt)
        : Number.NaN;

      // Fail closed: missing, malformed, or expired expiry values must never
      // produce an authenticated administrator session.
      if (
        !session ||
        typeof session.userId !== 'string' ||
        !session.userId.trim() ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs <= Date.now()
      ) {
        await sessionRef.delete();
        return null;
      }

      const adminRef = db.collection('adminUsers').doc(session.userId);
      const adminSnap = await adminRef.get();
      if (!adminSnap.exists) return null;

      const admin = adminSnap.data() as StoredAdminUser;
      const { passwordHash: _, ...safeUser } = admin;
      return {
        ...safeUser,
        mustChangePassword: Boolean(admin.mustChangePassword)
      };
    } catch (err) {
      console.error('[DB] Error validating session:', err);
      if (isStrictStorageMode()) throw err;
      return null;
    }
  }

  public async deleteSession(token: string): Promise<void> {
    if (!token) return;
    try {
      const db = this.getDB();
      await db.collection('sessions').doc(hashSessionToken(token)).delete();
    } catch (err) {
      console.error('[DB] Error deleting session:', err);
      throw err;
    }
  }

  public async revokeAllSessions(userId: string, adminUsername: string = 'admin'): Promise<number> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const sessionsSnap = await transaction.get(firestore.collection('sessions'));
        const userSessions = sessionsSnap.docs.filter((doc: any) => (doc.data() as Session).userId === userId);
        const audit = this.buildAuditLog(
          'Revoke All Sessions', adminUsername, 'auth', userId,
          `Revoked ${userSessions.length} active sessions`
        );
        userSessions.forEach((doc: any) => transaction.delete(doc.ref));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return userSessions.length;
      });
    }
    const db = this.getDB();
    const sessionsSnaps = await db.collection('sessions').get();
    const userSessions = sessionsSnaps.docs.filter(d => (d.data() as Session).userId === userId);

    if (userSessions.length > 0) {
      const batch = db.batch();
      userSessions.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    await this.addAuditLog('Revoke All Sessions', adminUsername, 'auth', userId, `Revoked ${userSessions.length} active sessions`);
    return userSessions.length;
  }

  public async updateAdminPassword(
    userId: string,
    currentPlain: string,
    newPlain: string,
    adminUsername: string
  ): Promise<{ success: boolean; error?: string; newToken?: string; user?: AdminUser }> {
    if (!newPlain || newPlain.length < 8) {
      return { success: false, error: 'New password must be at least 8 characters long' };
    }
    if (isStrictStorageMode() || (this.firestore && this.firestoreAvailable)) {
      const newHash = bcrypt.hashSync(newPlain, bcrypt.genSaltSync(10));
      const newToken = crypto.randomBytes(32).toString('hex');
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      return this.runProductionTransaction(async (transaction, firestore) => {
        const adminRef = firestore.collection('adminUsers').doc(userId);
        const adminSnap = await transaction.get(adminRef);
        if (!adminSnap.exists) return { success: false, error: 'Administrator not found' };
        const admin = adminSnap.data() as StoredAdminUser;
        if (!bcrypt.compareSync(currentPlain, admin.passwordHash)) {
          return { success: false, error: 'Current password is incorrect' };
        }
        const sessionsSnap = await transaction.get(firestore.collection('sessions'));
        const audit = this.buildAuditLog(
          'Password Changed', adminUsername, 'auth', admin.id,
          'Admin password successfully updated and existing sessions invalidated'
        );
        transaction.update(adminRef, { passwordHash: newHash, mustChangePassword: false });
        sessionsSnap.docs
          .filter((doc: any) => (doc.data() as Session).userId === userId)
          .forEach((doc: any) => transaction.delete(doc.ref));
        const sessionId = hashSessionToken(newToken);
        transaction.set(firestore.collection('sessions').doc(sessionId), sanitizeForFirestore({
          id: sessionId,
          userId: admin.id,
          username: admin.username,
          createdAt: now,
          expiresAt
        }));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        const { passwordHash: _, ...userSafe } = admin;
        return {
          success: true,
          newToken,
          user: { ...userSafe, mustChangePassword: false }
        };
      });
    }
    const adminIndex = this.localStore.adminUsers.findIndex(admin => admin.id === userId);
    if (adminIndex < 0) return { success: false, error: 'Administrator not found' };
    const admin = this.localStore.adminUsers[adminIndex];
    if (!bcrypt.compareSync(currentPlain, admin.passwordHash)) {
      return { success: false, error: 'Current password is incorrect' };
    }

    const newHash = bcrypt.hashSync(newPlain, bcrypt.genSaltSync(10));
    const newToken = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const sessionId = hashSessionToken(newToken);
    const updatedAdmin = { ...admin, passwordHash: newHash, mustChangePassword: false };
    const audit = this.buildAuditLog(
      'Password Changed', adminUsername, 'auth', admin.id,
      'Admin password successfully updated and existing sessions invalidated'
    );
    const previousStore = this.localStore;
    this.localStore = {
      ...previousStore,
      adminUsers: previousStore.adminUsers.map((item, index) => index === adminIndex ? updatedAdmin : item),
      sessions: [
        ...previousStore.sessions.filter(session => session.userId !== userId),
        { id: sessionId, userId: admin.id, username: admin.username, createdAt: now, expiresAt }
      ],
      auditLogs: [...previousStore.auditLogs, audit]
    };
    try {
      // One atomic file replacement commits the password, session revocation,
      // replacement session, and audit entry together.
      this.saveLocalStore();
    } catch (error) {
      this.localStore = previousStore;
      throw error;
    }

    const { passwordHash: _, ...userSafe } = updatedAdmin;
    return {
      success: true,
      newToken,
      user: { ...userSafe, mustChangePassword: false }
    };
  }

  public async resetAdminPassword(newPlain: string, adminUsername: string = 'admin'): Promise<boolean> {
    if (!newPlain || newPlain.length < 8) {
      throw new Error('Password must be at least 8 characters long');
    }
    if (isStrictStorageMode()) {
      const newHash = bcrypt.hashSync(newPlain, bcrypt.genSaltSync(10));
      return this.runProductionTransaction(async (transaction, firestore) => {
        const adminSnaps = await transaction.get(firestore.collection('adminUsers'));
        const adminDoc = adminSnaps.docs.find((doc: any) =>
          String(doc.data().username || '').toLowerCase() === adminUsername.toLowerCase()
        );
        if (!adminDoc) return false;
        const admin = adminDoc.data() as StoredAdminUser;
        const sessionsSnap = await transaction.get(firestore.collection('sessions'));
        const audit = this.buildAuditLog(
          'Admin Password Reset', admin.username, 'auth', admin.id,
          'Administrator password reset via server CLI/recovery'
        );
        transaction.update(adminDoc.ref, { passwordHash: newHash, mustChangePassword: false });
        sessionsSnap.docs.forEach((doc: any) => transaction.delete(doc.ref));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }
    const db = this.getDB();
    const adminSnaps = await db.collection('adminUsers').get();
    const admins = adminSnaps.docs.map(d => d.data() as StoredAdminUser);
    const admin = admins.find(u => u.username.toLowerCase() === adminUsername.toLowerCase());
    if (!admin) return false;

    const newHash = bcrypt.hashSync(newPlain, bcrypt.genSaltSync(10));
    await db.collection('adminUsers').doc(admin.id).update({
      passwordHash: newHash,
      mustChangePassword: false
    });

    // Invalidate all active sessions
    const sessionsSnaps = await db.collection('sessions').get();
    if (!sessionsSnaps.empty) {
      const batch = db.batch();
      sessionsSnaps.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    await this.addAuditLog('Admin Password Reset', admin.username, 'auth', admin.id, 'Administrator password reset via server CLI/recovery');
    return true;
  }

  // ==================== CLIENTS & INQUIRIES ====================
  private async findOrCreateClient(name: string, email: string, phone: string): Promise<Client> {
    const db = this.getDB();
    const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
    const cleanEmail = (email || '').trim().toLowerCase();

    const clientSnaps = await db.collection('clients').get();
    const clients = clientSnaps.docs.map(d => d.data() as Client);

    const client = resolveClientIdentityMatch(clientSnaps.docs, cleanEmail, cleanPhone)?.data() as Client | undefined;

    if (!client) {
      const newClient: Client = {
        id: `cli_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        name: name.trim(),
        email: email.trim(),
        phone: phone.trim(),
        whatsapp: phone.trim(),
        notes: '',
        inquiriesCount: 0,
        bookingsCount: 0,
        completedShootsCount: 0,
        totalRevenue: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await db.collection('clients').doc(newClient.id).set(sanitizeForFirestore(newClient));
      return newClient;
    } else {
      let needsUpdate = false;
      const updates: Partial<Client> = { updatedAt: new Date().toISOString() };
      if (!client.email && email) {
        updates.email = email.trim();
        client.email = email.trim();
        needsUpdate = true;
      }
      if (!client.phone && phone) {
        updates.phone = phone.trim();
        client.phone = phone.trim();
        needsUpdate = true;
      }
      if (needsUpdate) {
        await db.collection('clients').doc(client.id).update(sanitizeForFirestore(updates));
      }
      return client;
    }
  }

  public async createInquiry(form: InquiryFormData): Promise<Inquiry> {
    if (isStrictStorageMode()) {
      const now = new Date().toISOString();
      const reference = generateReference('NS');
      const inquiryId = `inq_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      return this.runProductionTransaction(async (transaction, firestore) => {
        const clientsSnap = await transaction.get(firestore.collection('clients'));
        const cleanEmail = (form.email || '').trim().toLowerCase();
        const cleanPhone = (form.phoneOrWhatsapp || '').replace(/[^0-9]/g, '');
        const existingDoc = resolveClientIdentityMatch(clientsSnap.docs, cleanEmail, cleanPhone);
        const clientRef = existingDoc
          ? existingDoc.ref
          : firestore.collection('clients').doc(`cli_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
        const existingClient = existingDoc ? existingDoc.data() as Client : null;
        const client: Client = {
          ...(existingClient || {
            id: clientRef.id,
            name: form.fullName.trim(),
            email: (form.email || '').trim(),
            phone: (form.phoneOrWhatsapp || '').trim(),
            whatsapp: (form.phoneOrWhatsapp || '').trim(),
            notes: '',
            inquiriesCount: 0,
            bookingsCount: 0,
            completedShootsCount: 0,
            totalRevenue: 0,
            createdAt: now
          }),
          email: existingClient?.email || (form.email || '').trim(),
          phone: existingClient?.phone || (form.phoneOrWhatsapp || '').trim(),
          whatsapp: existingClient?.whatsapp || (form.phoneOrWhatsapp || '').trim(),
          inquiriesCount: (existingClient?.inquiriesCount || 0) + 1,
          updatedAt: now
        };
        const inquiry: Inquiry = {
          id: inquiryId,
          reference,
          clientName: form.fullName.trim(),
          email: (form.email || '').trim(),
          phone: (form.phoneOrWhatsapp || '').trim(),
          shootType: form.shootType || 'Editorial & Fashion',
          preferredDate: form.preferredDate || '',
          location: form.location || '',
          budgetRange: form.budgetRange || 'Custom Scoping',
          message: form.message || '',
          submittedAt: now,
          status: 'New',
          notes: '',
          clientId: client.id
        };
        const audit = this.buildAuditLog(
          'New Inquiry Received', 'visitor', 'inquiry', inquiry.id,
          'Inquiry ref: ' + reference + ' from ' + form.fullName
        );
        transaction.set(clientRef, sanitizeForFirestore(client));
        transaction.set(firestore.collection('inquiries').doc(inquiry.id), sanitizeForFirestore(inquiry));
        // Durable notification outbox: committed atomically with the inquiry.
        // Delivery is deliberately disabled until the administrator recipient and
        // verified sender are configured in the hosting secret store.
        const notificationRef = firestore.collection('notificationOutbox').doc(`inquiry_${inquiry.id}`);
        transaction.set(notificationRef, sanitizeForFirestore({
          id: `inquiry_${inquiry.id}`,
          type: 'new_inquiry',
          inquiryId: inquiry.id,
          reference: inquiry.reference,
          status: 'pending_configuration',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
          nextAttemptAt: null,
          sentAt: null,
          providerMessageId: null,
          lastError: null
        }));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return inquiry;
      });
    }
    const db = this.getDB();
    const client = await this.findOrCreateClient(form.fullName, form.email, form.phoneOrWhatsapp);
    const newCount = (client.inquiriesCount || 0) + 1;
    await db.collection('clients').doc(client.id).update({
      inquiriesCount: newCount,
      updatedAt: new Date().toISOString()
    });

    const reference = generateReference('NS');
    const inquiry: Inquiry = {
      id: `inq_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      reference,
      clientName: form.fullName.trim(),
      email: (form.email || '').trim(),
      phone: (form.phoneOrWhatsapp || '').trim(),
      shootType: form.shootType || 'Editorial & Fashion',
      preferredDate: form.preferredDate || '',
      location: form.location || '',
      budgetRange: form.budgetRange || 'Custom Scoping',
      message: form.message || '',
      submittedAt: new Date().toISOString(),
      status: 'New',
      notes: '',
      clientId: client.id
    };

    await db.collection('inquiries').doc(inquiry.id).set(sanitizeForFirestore(inquiry));
    await this.addAuditLog('New Inquiry Received', 'visitor', 'inquiry', inquiry.id, `Inquiry ref: ${reference} from ${form.fullName}`);
    return inquiry;
  }

  public async getInquiries(search?: string, status?: string): Promise<Inquiry[]> {
    const db = this.getDB();
    const snaps = await db.collection('inquiries').get();
    let inquiries = snaps.docs.map(d => d.data() as Inquiry);

    return inquiries.filter(inq => {
      const matchesSearch = !search ||
        (inq.clientName && inq.clientName.toLowerCase().includes(search.toLowerCase())) ||
        (inq.reference && inq.reference.toLowerCase().includes(search.toLowerCase())) ||
        (inq.email && inq.email.toLowerCase().includes(search.toLowerCase())) ||
        (inq.phone && inq.phone.includes(search)) ||
        (inq.location && inq.location.toLowerCase().includes(search.toLowerCase()));

      const matchesStatus = !status || status === 'all' || inq.status === status;
      return matchesSearch && matchesStatus;
    }).sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
  }

  public async getInquiryById(id: string): Promise<Inquiry | null> {
    const db = this.getDB();
    const snap = await db.collection('inquiries').doc(id).get();
    return snap.exists ? (snap.data() as Inquiry) : null;
  }

  public async updateInquiry(id: string, updates: Partial<Inquiry>, adminUsername: string): Promise<Inquiry | null> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('inquiries').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return null;
        const inquiry = snap.data() as Inquiry;
        const allowedStatuses: InquiryStatus[] = ['New', 'Contacted', 'Quoted', 'Confirmed', 'Completed', 'Cancelled', 'Archived'];
        const inquiryUpdates: Partial<Pick<Inquiry, 'status' | 'notes'>> = {};
        if (updates.status !== undefined) {
          if (!allowedStatuses.includes(updates.status)) {
            const error: any = new Error('Invalid inquiry status.');
            error.code = 'INVALID_FINANCIAL_VALUE';
            throw error;
          }
          inquiryUpdates.status = updates.status;
        }
        if (updates.notes !== undefined) inquiryUpdates.notes = String(updates.notes).trim();
        const sanitized = sanitizeForFirestore(inquiryUpdates);
        const updated = { ...inquiry, ...inquiryUpdates };
        const statusChanged = Boolean(inquiryUpdates.status && inquiryUpdates.status !== inquiry.status);
        const audit = this.buildAuditLog(
          statusChanged ? 'Inquiry Status Changed' : 'Inquiry Updated',
          adminUsername,
          'inquiry',
          id,
          statusChanged
            ? `Status updated from ${inquiry.status} to ${updates.status}`
            : 'Inquiry details/notes updated'
        );
        transaction.update(ref, sanitized);
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return updated;
      });
    }
    const db = this.getDB();
    const ref = db.collection('inquiries').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return null;

    const inq = snap.data() as Inquiry;
    const allowedStatuses: InquiryStatus[] = ['New', 'Contacted', 'Quoted', 'Confirmed', 'Completed', 'Cancelled', 'Archived'];
    const inquiryUpdates: Partial<Pick<Inquiry, 'status' | 'notes'>> = {};
    if (updates.status !== undefined) {
      if (!allowedStatuses.includes(updates.status)) {
        const error: any = new Error('Invalid inquiry status.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }
      inquiryUpdates.status = updates.status;
    }
    if (updates.notes !== undefined) inquiryUpdates.notes = String(updates.notes).trim();
    await ref.update(sanitizeForFirestore(inquiryUpdates));

    const updated = { ...inq, ...inquiryUpdates };
    if (inquiryUpdates.status && inquiryUpdates.status !== inq.status) {
      await this.addAuditLog('Inquiry Status Changed', adminUsername, 'inquiry', id, `Status updated from ${inq.status} to ${inquiryUpdates.status}`);
    } else {
      await this.addAuditLog('Inquiry Updated', adminUsername, 'inquiry', id, 'Inquiry details/notes updated');
    }

    return updated;
  }

  public async deleteInquiry(id: string, adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('inquiries').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return false;
        const inquiry = snap.data() as Inquiry;
        const linked = await transaction.get(firestore.collection('bookings').where('inquiryId', '==', id).limit(1));
        if (inquiry.convertedBookingId || !linked.empty) {
          const error: any = new Error('A converted inquiry is linked to booking history and cannot be deleted.');
          error.code = 'FINANCIAL_RECORD_LOCKED';
          throw error;
        }
        let clientRef: any = null;
        let clientSnap: any = null;
        if (inquiry.clientId) {
          clientRef = firestore.collection('clients').doc(inquiry.clientId);
          clientSnap = await transaction.get(clientRef);
          if (!clientSnap.exists) {
            const error: any = new Error('Associated client record is missing; inquiry deletion was not committed.');
            error.code = 'RECORD_NOT_FOUND';
            throw error;
          }
        }
        const audit = this.buildAuditLog(
          'Inquiry Deleted', adminUsername, 'inquiry', id,
          'Deleted inquiry ref ' + inquiry.reference
        );
        transaction.delete(ref);
        if (clientRef && clientSnap) {
          const client = clientSnap.data() as Client;
          transaction.update(clientRef, {
            inquiriesCount: Math.max(0, (client.inquiriesCount || 0) - 1),
            updatedAt: new Date().toISOString()
          });
        }
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }
    const db = this.getDB();
    const ref = db.collection('inquiries').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;

    const inq = snap.data() as Inquiry;
    // The non-strict local-store adapter intentionally exposes only basic
    // collection reads, not Firestore's query-builder API. Keep this preview
    // path compatible while strict production mode uses the indexed query above.
    const linkedBookings = await db.collection('bookings').get();
    const hasLinkedBooking = linkedBookings.docs.some((doc: any) =>
      (doc.data() as Booking).inquiryId === id
    );
    if (inq.convertedBookingId || hasLinkedBooking) {
      const error: any = new Error('A converted inquiry is linked to booking history and cannot be deleted.');
      error.code = 'FINANCIAL_RECORD_LOCKED';
      throw error;
    }
    let clientRef: any = null;
    let clientSnap: any = null;
    if (inq.clientId) {
      clientRef = db.collection('clients').doc(inq.clientId);
      clientSnap = await clientRef.get();
      if (!clientSnap.exists) {
        const error: any = new Error('Associated client record is missing; inquiry deletion was not committed.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
    }
    await ref.delete();
    if (clientRef && clientSnap) {
      const client = clientSnap.data() as Client;
      await clientRef.update({
        inquiriesCount: Math.max(0, (client.inquiriesCount || 0) - 1),
        updatedAt: new Date().toISOString()
      });
    }
    await this.addAuditLog('Inquiry Deleted', adminUsername, 'inquiry', id, `Deleted inquiry ref ${inq.reference}`);
    return true;
  }

  // ==================== BOOKINGS ====================
  public async createBooking(data: Partial<Booking>, adminUsername: string): Promise<Booking> {
    const db = this.getDB();
    const bookingRef = generateReference('NS');
    const quote = roundNonNegativeMoney(data.quoteAmount, 'Quote amount');
    const deposit = roundNonNegativeMoney(data.depositAmount, 'Deposit amount');
    const additional = roundNonNegativeMoney(data.additionalPayment, 'Additional payment');
    const finalP = roundNonNegativeMoney(data.finalPayment, 'Final payment');
    const refund = roundNonNegativeMoney(data.refundAmount, 'Refund amount');
    const collected = Math.round((deposit + additional + finalP + Number.EPSILON) * 100) / 100;
    if (refund > collected) {
      const error: any = new Error('Refund amount cannot exceed the total amount collected.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const totalPaid = Math.max(0, Math.round((collected - refund + Number.EPSILON) * 100) / 100);
    const paymentStatus: PaymentStatus = derivePaymentStatus(quote, collected, refund, deposit);
    const allowedBookingStatuses: BookingStatus[] = ['Inquiry', 'Quoted', 'Awaiting Deposit', 'Confirmed', 'In Progress', 'Completed', 'Cancelled'];
    if (data.bookingStatus && !allowedBookingStatuses.includes(data.bookingStatus)) {
      const error: any = new Error('Invalid booking status.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const bookingStatus: BookingStatus = data.bookingStatus || 'Confirmed';
    const bookingDate = data.date || new Date().toISOString().split('T')[0];
    if (!isValidDateOnly(bookingDate)) {
      const error: any = new Error('Booking date must be a valid YYYY-MM-DD date.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const originalAmount = data.originalAmount !== undefined && data.originalAmount !== null
      ? roundNonNegativeMoney(data.originalAmount, 'Original amount') : undefined;
    const exchangeRate = normalizeExchangeRate(data.exchangeRate);
    const now = new Date().toISOString();
    const bookingId = `bk_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    const bookingBase: Omit<Booking, 'clientId' | 'clientName' | 'clientEmail' | 'clientPhone'> = {
      id: bookingId,
      bookingReference: bookingRef,
      serviceId: data.serviceId || '',
      serviceTitle: data.serviceTitle || 'Editorial Shoot',
      date: bookingDate,
      time: data.time || '10:00 AM',
      location: data.location || 'Studio',
      quoteAmount: quote,
      originalAmount,
      originalCurrency: data.originalCurrency ? String(data.originalCurrency).toUpperCase() : undefined,
      exchangeRate,
      rateType: data.rateType || (data.exchangeRate ? 'live' : undefined),
      convertedAt: data.convertedAt || (data.originalCurrency && data.originalCurrency !== 'GHS' ? now : undefined),
      depositAmount: deposit,
      additionalPayment: additional,
      finalPayment: finalP,
      refundAmount: refund,
      totalPaid,
      flaggedOverpayment: quote > 0 && totalPaid > quote,
      paymentStatus,
      bookingStatus,
      notes: data.notes || '',
      inquiryId: data.inquiryId || null,
      createdAt: now,
      updatedAt: now
    };

    if (isStrictStorageMode() || data.inquiryId) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        // Validate and read every related record before making any writes. In
        // particular, client creation must share this transaction so a failed
        // booking cannot leave an orphan client record behind.
        let inquiryRef: any = null;
        let inquirySnap: any = null;
        let sourceInquiry: Inquiry | null = null;
        if (data.inquiryId) {
          inquiryRef = firestore.collection('inquiries').doc(data.inquiryId);
          inquirySnap = await transaction.get(inquiryRef);
          if (!inquirySnap.exists) {
            const error: any = new Error('Source inquiry no longer exists; booking was not committed.');
            error.code = 'RECORD_NOT_FOUND';
            throw error;
          }
          sourceInquiry = inquirySnap.data() as Inquiry;
          const existingConversions = await transaction.get(
            firestore.collection('bookings').where('inquiryId', '==', data.inquiryId)
          );
          if (sourceInquiry.convertedBookingId || !existingConversions.empty) {
            const error: any = new Error('This inquiry has already been converted into a booking.');
            error.code = 'DUPLICATE_CONVERSION';
            throw error;
          }
        }

        const clientsSnap = await transaction.get(firestore.collection('clients'));
        const cleanEmail = (data.clientEmail || sourceInquiry?.email || '').trim().toLowerCase();
        const cleanPhone = (data.clientPhone || sourceInquiry?.phone || '').replace(/[^0-9]/g, '');
        const identityMatch = resolveClientIdentityMatch(clientsSnap.docs, cleanEmail, cleanPhone);
        const linkedInquiryClient = sourceInquiry?.clientId
          ? clientsSnap.docs.find((doc: any) => doc.id === sourceInquiry!.clientId) || null
          : null;
        if (sourceInquiry?.clientId && !linkedInquiryClient) {
          const error: any = new Error('The source inquiry references a client record that no longer exists. Review the inquiry before converting it.');
          error.code = 'RECORD_NOT_FOUND';
          throw error;
        }
        if (linkedInquiryClient && identityMatch && linkedInquiryClient.id !== identityMatch.id) {
          const error: any = new Error('The source inquiry and supplied contact details resolve to different clients. Review the records before converting; no records were merged or changed.');
          error.code = 'CLIENT_IDENTITY_CONFLICT';
          throw error;
        }
        const clientDoc = linkedInquiryClient || identityMatch;

        const clientRef = clientDoc
          ? clientDoc.ref
          : firestore.collection('clients').doc(`cli_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`);
        const existingClient = clientDoc ? clientDoc.data() as Client : null;
        const client: Client = existingClient || {
          id: clientRef.id,
          name: (data.clientName || sourceInquiry?.clientName || 'Client').trim(),
          email: (data.clientEmail || sourceInquiry?.email || '').trim(),
          phone: (data.clientPhone || sourceInquiry?.phone || '').trim(),
          whatsapp: (data.clientPhone || sourceInquiry?.phone || '').trim(),
          notes: '',
          inquiriesCount: 0,
          bookingsCount: 0,
          completedShootsCount: 0,
          totalRevenue: 0,
          createdAt: now,
          updatedAt: now
        };

        const clientEmail = client.email || (data.clientEmail || sourceInquiry?.email || '').trim();
        const clientPhone = client.phone || (data.clientPhone || sourceInquiry?.phone || '').trim();
        const booking: Booking = {
          ...bookingBase,
          clientId: client.id,
          clientName: (data.clientName || sourceInquiry?.clientName || client.name).trim(),
          clientEmail: (data.clientEmail || sourceInquiry?.email || clientEmail).trim(),
          clientPhone: (data.clientPhone || sourceInquiry?.phone || clientPhone).trim()
        };

        const completedCount = (client.completedShootsCount || 0) + (booking.bookingStatus === 'Completed' ? 1 : 0);
        const updatedClient: Client = {
          ...client,
          email: clientEmail,
          phone: clientPhone,
          whatsapp: client.whatsapp || clientPhone,
          bookingsCount: (client.bookingsCount || 0) + 1,
          completedShootsCount: completedCount,
          totalRevenue: Math.round(((client.totalRevenue || 0) + totalPaid + Number.EPSILON) * 100) / 100,
          updatedAt: now
        };
        const audit = this.buildAuditLog(
          'Booking Created', adminUsername, 'booking', booking.id,
          'Created booking ' + bookingRef + ' for ' + booking.clientName
        );

        transaction.set(clientRef, sanitizeForFirestore(updatedClient));
        transaction.set(firestore.collection('bookings').doc(booking.id), sanitizeForFirestore(booking));
        if (inquiryRef) {
          transaction.update(inquiryRef, {
            status: 'Confirmed',
            convertedBookingId: booking.id
          });
        }
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return booking;
      });
    }

    const client = await this.findOrCreateClient(
      data.clientName || 'Client',
      data.clientEmail || '',
      data.clientPhone || ''
    );
    const booking: Booking = {
      ...bookingBase,
      clientId: client.id,
      clientName: (data.clientName || client.name).trim(),
      clientEmail: (data.clientEmail || client.email).trim(),
      clientPhone: (data.clientPhone || client.phone).trim()
    };

    await db.collection('bookings').doc(booking.id).set(sanitizeForFirestore(booking));
    const newBookingsCount = (client.bookingsCount || 0) + 1;
    const newCompletedCount = booking.bookingStatus === 'Completed' ? (client.completedShootsCount || 0) + 1 : (client.completedShootsCount || 0);
    const newTotalRevenue = (client.totalRevenue || 0) + totalPaid;
    await db.collection('clients').doc(client.id).update({
      bookingsCount: newBookingsCount,
      completedShootsCount: newCompletedCount,
      totalRevenue: newTotalRevenue,
      updatedAt: new Date().toISOString()
    });

    if (data.inquiryId) {
      const inqRef = db.collection('inquiries').doc(data.inquiryId);
      const inqSnap = await inqRef.get();
      if (inqSnap.exists) {
        await inqRef.update({
          status: 'Confirmed',
          convertedBookingId: booking.id
        });
      }
    }

    await this.addAuditLog('Booking Created', adminUsername, 'booking', booking.id, `Created booking ${bookingRef} for ${booking.clientName}`);
    return booking;
  }

  public async getBookings(search?: string, status?: string): Promise<Booking[]> {
    const db = this.getDB();
    const snaps = await db.collection('bookings').get();
    let bookings = snaps.docs.map(d => d.data() as Booking);

    return bookings.filter(b => {
      const matchesSearch = !search ||
        (b.clientName && b.clientName.toLowerCase().includes(search.toLowerCase())) ||
        (b.bookingReference && b.bookingReference.toLowerCase().includes(search.toLowerCase())) ||
        (b.clientEmail && b.clientEmail.toLowerCase().includes(search.toLowerCase())) ||
        (b.serviceTitle && b.serviceTitle.toLowerCase().includes(search.toLowerCase())) ||
        (b.location && b.location.toLowerCase().includes(search.toLowerCase()));

      const matchesStatus = !status || status === 'all' || b.bookingStatus === status;
      return matchesSearch && matchesStatus;
    }).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  public async getBookingById(id: string): Promise<Booking | null> {
    const db = this.getDB();
    const snap = await db.collection('bookings').doc(id).get();
    return snap.exists ? (snap.data() as Booking) : null;
  }


  private buildLegacyOpeningEvents(booking: Booking, recordedAt: string): FinancialEvent[] {
    const base = {
      bookingId: booking.id, bookingReference: booking.bookingReference, clientId: booking.clientId,
      clientName: booking.clientName, serviceTitle: booking.serviceTitle,
      currency: 'GHS' as const, recordedAt, paymentMethod: 'Unspecified (legacy)' as const,
      actor: 'system-migration', legacyDateUnknown: true
    };
    const events: FinancialEvent[] = [];
    const components: Array<{ field: 'depositAmount' | 'additionalPayment' | 'finalPayment'; component: 'deposit' | 'additional_payment' | 'final_payment' }> = [
      { field: 'depositAmount', component: 'deposit' },
      { field: 'additionalPayment', component: 'additional_payment' },
      { field: 'finalPayment', component: 'final_payment' }
    ];
    for (const item of components) {
      const amount = Number(booking[item.field] || 0);
      if (amount <= 0) continue;
      events.push({
        ...base, id: 'legacy-' + item.component + '-' + booking.id,
        eventType: 'opening_balance', component: item.component, amount,
        idempotencyKey: 'legacy-opening:' + booking.id + ':' + item.component,
        notes: 'Imported legacy gross payment component. Original payment date and method were not recorded.'
      });
    }
    const refund = Number(booking.refundAmount || 0);
    if (refund > 0) {
      events.push({
        ...base, id: 'legacy-refund-' + booking.id,
        eventType: 'refund', amount: refund,
        idempotencyKey: 'legacy-opening:' + booking.id + ':refund',
        notes: 'Imported legacy refund total. Original refund date and method were not recorded.'
      });
    }
    return events;
  }

  public async recordBookingPayment(
    bookingId: string,
    input: { amount: number; component: 'deposit' | 'additional_payment' | 'final_payment'; eventDate: string; paymentMethod: string; reference?: string; notes?: string; idempotencyKey: string },
    adminUsername: string
  ): Promise<FinancialEvent> {
    const amount = roundNonNegativeMoney(input.amount, 'Payment amount');
    const reference = String(input.reference || '').trim();
    const notes = String(input.notes || '').trim();
    const idempotencyKey = String(input.idempotencyKey || '').trim();
    const allowedMethods = ['Mobile Money', 'Bank Transfer', 'Cash', 'Credit/Debit Card', 'Other'];
    if (amount <= 0 || !isValidDateOnly(input.eventDate) || !allowedMethods.includes(input.paymentMethod) ||
      idempotencyKey.length < 8 || idempotencyKey.length > 128 || reference.length > 120 || notes.length > 500 ||
      !['deposit', 'additional_payment', 'final_payment'].includes(input.component)) {
      const error: any = new Error('A positive payment amount, valid payment date, payment method and idempotency key are required.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const fingerprintPayload = {
      bookingId, amount, component: input.component, eventDate: input.eventDate,
      paymentMethod: input.paymentMethod, reference, notes
    };
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');
    const id = 'fe_' + crypto.createHash('sha256').update(bookingId + ':payment:' + idempotencyKey).digest('hex').slice(0, 40);
    const now = new Date().toISOString();

    // Financial mutations are deliberately Firestore-transaction-only. The local
    // JSON adapter cannot atomically commit the event, booking projection, client
    // revenue and audit record, so it must never acknowledge a ledger mutation.
    return this.runProductionTransaction(async (transaction, firestore) => {
      const eventRef = firestore.collection('financialEvents').doc(id);
      const existingSnap = await transaction.get(eventRef);
      if (existingSnap.exists) {
        const existing = existingSnap.data() as FinancialEvent;
        const sameLegacyPayload = existing.amount === amount &&
          existing.component === input.component && existing.eventDate === input.eventDate &&
          existing.paymentMethod === input.paymentMethod &&
          String(existing.reference || '') === reference && String(existing.notes || '') === notes;
        if (existing.requestFingerprint !== requestFingerprint && !(existing.requestFingerprint === undefined && sameLegacyPayload)) {
          const error: any = new Error('This idempotency key was already used with different payment details. No new payment was recorded.');
          error.code = 'IDEMPOTENCY_CONFLICT';
          throw error;
        }
        return existing;
      }

      const bookingRef = firestore.collection('bookings').doc(bookingId);
      const bookingSnap = await transaction.get(bookingRef);
      if (!bookingSnap.exists) {
        const error: any = new Error('Booking not found.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
      const booking = bookingSnap.data() as Booking;
      const priorEvents = await transaction.get(firestore.collection('financialEvents').where('bookingId', '==', bookingId).limit(1));
      const legacyEvents = priorEvents.empty ? this.buildLegacyOpeningEvents(booking, now) : [];
      const componentField = input.component === 'deposit' ? 'depositAmount' :
        input.component === 'additional_payment' ? 'additionalPayment' : 'finalPayment';
      const updatedComponent = roundNonNegativeMoney(Number(booking[componentField] || 0) + amount, 'Payment total');
      const collected = roundNonNegativeMoney(
        Number(booking.depositAmount || 0) + Number(booking.additionalPayment || 0) +
        Number(booking.finalPayment || 0) + amount, 'Collected total'
      );
      const refunded = roundNonNegativeMoney(booking.refundAmount || 0, 'Refund total');
      const totalPaid = Math.max(0, Math.round((collected - refunded + Number.EPSILON) * 100) / 100);
      const clientRef = booking.clientId ? firestore.collection('clients').doc(booking.clientId) : null;
      const clientSnap = clientRef ? await transaction.get(clientRef) : null;
      if (clientRef && !clientSnap?.exists) {
        const error: any = new Error('Associated client record is missing; payment was not recorded.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
      const event: FinancialEvent = {
        id, bookingId, bookingReference: booking.bookingReference, clientId: booking.clientId,
        clientName: booking.clientName, serviceTitle: booking.serviceTitle, eventType: 'payment',
        component: input.component, amount, currency: 'GHS', eventDate: input.eventDate,
        recordedAt: now, paymentMethod: input.paymentMethod as any,
        reference: reference || undefined, notes: notes || undefined, actor: adminUsername,
        idempotencyKey, requestFingerprint
      };
      const audit = this.buildAuditLog(
        'Payment Recorded', adminUsername, 'finance', id,
        'Recorded GH₵' + amount.toFixed(2) + ' payment for ' + booking.bookingReference
      );

      for (const legacyEvent of legacyEvents) {
        transaction.set(firestore.collection('financialEvents').doc(legacyEvent.id), sanitizeForFirestore(legacyEvent));
      }
      transaction.create(eventRef, sanitizeForFirestore(event));
      transaction.update(bookingRef, {
        [componentField]: updatedComponent, totalPaid,
        flaggedOverpayment: Number(booking.quoteAmount || 0) > 0 && totalPaid > Number(booking.quoteAmount || 0),
        paymentStatus: derivePaymentStatus(
          Number(booking.quoteAmount || 0), collected, refunded,
          input.component === 'deposit' ? updatedComponent : Number(booking.depositAmount || 0)
        ),
        updatedAt: now
      });
      if (clientRef && clientSnap) {
        transaction.update(clientRef, {
          totalRevenue: Math.round((Number(clientSnap.data()?.totalRevenue || 0) + amount + Number.EPSILON) * 100) / 100,
          updatedAt: now
        });
      }
      transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      return event;
    });
  }

  public async recordBookingRefund(
    bookingId: string,
    input: { amount: number; eventDate: string; paymentMethod: string; reference?: string; notes?: string; idempotencyKey: string },
    adminUsername: string
  ): Promise<FinancialEvent> {
    const amount = roundNonNegativeMoney(input.amount, 'Refund amount');
    const reference = String(input.reference || '').trim();
    const notes = String(input.notes || '').trim();
    const idempotencyKey = String(input.idempotencyKey || '').trim();
    const allowedMethods = ['Mobile Money', 'Bank Transfer', 'Cash', 'Credit/Debit Card', 'Other'];
    if (amount <= 0 || !isValidDateOnly(input.eventDate) || !allowedMethods.includes(input.paymentMethod) ||
      idempotencyKey.length < 8 || idempotencyKey.length > 128 || reference.length > 120 || notes.length > 500) {
      const error: any = new Error('A positive refund amount, valid refund date, payment method and idempotency key are required.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }

    const fingerprintPayload = { bookingId, amount, eventDate: input.eventDate, paymentMethod: input.paymentMethod, reference, notes };
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');
    const id = 'fe_' + crypto.createHash('sha256').update(bookingId + ':refund:' + idempotencyKey).digest('hex').slice(0, 40);
    const now = new Date().toISOString();

    return this.runProductionTransaction(async (transaction, firestore) => {
      const eventRef = firestore.collection('financialEvents').doc(id);
      const existingSnap = await transaction.get(eventRef);
      if (existingSnap.exists) {
        const existing = existingSnap.data() as FinancialEvent;
        const sameLegacyPayload = existing.amount === amount && existing.eventDate === input.eventDate &&
          existing.paymentMethod === input.paymentMethod && String(existing.reference || '') === reference &&
          String(existing.notes || '') === notes;
        if (existing.requestFingerprint !== requestFingerprint &&
          !(existing.requestFingerprint === undefined && sameLegacyPayload)) {
          const error: any = new Error('This idempotency key was already used with different refund details. No new refund was recorded.');
          error.code = 'IDEMPOTENCY_CONFLICT';
          throw error;
        }
        return existing;
      }

      const bookingRef = firestore.collection('bookings').doc(bookingId);
      const bookingSnap = await transaction.get(bookingRef);
      if (!bookingSnap.exists) {
        const error: any = new Error('Booking not found.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
      const booking = bookingSnap.data() as Booking;
      const priorEvents = await transaction.get(
        firestore.collection('financialEvents').where('bookingId', '==', bookingId).limit(1)
      );
      const legacyEvents = priorEvents.empty ? this.buildLegacyOpeningEvents(booking, now) : [];
      const grossCollected = roundNonNegativeMoney(
        Number(booking.depositAmount || 0) + Number(booking.additionalPayment || 0) + Number(booking.finalPayment || 0),
        'Collected total'
      );
      const alreadyRefunded = roundNonNegativeMoney(booking.refundAmount || 0, 'Previously refunded total');
      if (amount > grossCollected - alreadyRefunded + 0.000001) {
        const error: any = new Error('Refund cannot exceed the remaining amount collected.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }

      const newRefundTotal = Math.round((alreadyRefunded + amount + Number.EPSILON) * 100) / 100;
      const totalPaid = Math.max(0, Math.round((grossCollected - newRefundTotal + Number.EPSILON) * 100) / 100);
      const quote = Number(booking.quoteAmount || 0);
      const clientRef = booking.clientId ? firestore.collection('clients').doc(booking.clientId) : null;
      const clientSnap = clientRef ? await transaction.get(clientRef) : null;
      if (clientRef && !clientSnap?.exists) {
        const error: any = new Error('Associated client record is missing; refund was not recorded.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }

      const event: FinancialEvent = {
        id, bookingId, bookingReference: booking.bookingReference, clientId: booking.clientId,
        clientName: booking.clientName, serviceTitle: booking.serviceTitle, eventType: 'refund',
        amount, currency: 'GHS', eventDate: input.eventDate, recordedAt: now,
        paymentMethod: input.paymentMethod as any, reference: reference || undefined,
        notes: notes || undefined, actor: adminUsername, idempotencyKey, requestFingerprint
      };
      const audit = this.buildAuditLog(
        'Refund Recorded', adminUsername, 'finance', id,
        'Recorded GH₵' + amount.toFixed(2) + ' refund for ' + booking.bookingReference
      );

      for (const legacyEvent of legacyEvents) {
        transaction.set(firestore.collection('financialEvents').doc(legacyEvent.id), sanitizeForFirestore(legacyEvent));
      }
      transaction.create(eventRef, sanitizeForFirestore(event));
      transaction.update(bookingRef, {
        refundAmount: newRefundTotal,
        totalPaid,
        flaggedOverpayment: quote > 0 && totalPaid > quote,
        paymentStatus: derivePaymentStatus(quote, grossCollected, newRefundTotal, Number(booking.depositAmount || 0)),
        updatedAt: now
      });
      if (clientRef && clientSnap) {
        transaction.update(clientRef, {
          totalRevenue: Math.max(0, Math.round((Number(clientSnap.data()?.totalRevenue || 0) - amount + Number.EPSILON) * 100) / 100),
          updatedAt: now
        });
      }
      transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      return event;
    });
  }

  public async amendBookingQuote(
    bookingId: string,
    input: { newQuoteAmount: number; reason: string; clientAccepted: boolean; acceptanceChannel: 'WhatsApp' | 'Phone' | 'Email' | 'In person' | 'Other'; idempotencyKey: string },
    adminUsername: string
  ): Promise<BookingQuoteAmendment> {
    const newQuoteAmount = roundNonNegativeMoney(input.newQuoteAmount, 'Revised quote');
    const reason = String(input.reason || '').trim();
    const idempotencyKey = String(input.idempotencyKey || '').trim();
    const channels = ['WhatsApp', 'Phone', 'Email', 'In person', 'Other'];
    if (reason.length < 10 || reason.length > 1000 || input.clientAccepted !== true || !channels.includes(input.acceptanceChannel) || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      const error: any = new Error('A revised quote, reason, confirmed client acceptance, acceptance channel and idempotency key are required.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const fingerprintPayload = { bookingId, newQuoteAmount, reason, clientAccepted: true, acceptanceChannel: input.acceptanceChannel };
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');
    const id = 'bqa_' + crypto.createHash('sha256').update(bookingId + ':quote-amendment:' + idempotencyKey).digest('hex').slice(0, 40);
    const now = new Date().toISOString();
    return this.runProductionTransaction(async (transaction, firestore) => {
      const amendmentRef = firestore.collection('bookingQuoteAmendments').doc(id);
      const existingSnap = await transaction.get(amendmentRef);
      if (existingSnap.exists) {
        const existing = existingSnap.data() as BookingQuoteAmendment;
        if (existing.requestFingerprint !== requestFingerprint) {
          const error: any = new Error('This amendment request key was already used with different details. No second amendment was recorded.');
          error.code = 'IDEMPOTENCY_CONFLICT';
          throw error;
        }
        return existing;
      }
      const bookingRef = firestore.collection('bookings').doc(bookingId);
      const bookingSnap = await transaction.get(bookingRef);
      if (!bookingSnap.exists) {
        const error: any = new Error('Booking not found.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
      const booking = bookingSnap.data() as Booking;
      const previousQuoteAmount = roundNonNegativeMoney(booking.quoteAmount, 'Current quote');
      if (newQuoteAmount === previousQuoteAmount) {
        const error: any = new Error('The revised quote must be different from the current quote.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }
      const amendment: BookingQuoteAmendment = {
        id, bookingId, bookingReference: booking.bookingReference, previousQuoteAmount,
        previousOriginalAmount: booking.originalAmount,
        previousOriginalCurrency: booking.originalCurrency,
        previousExchangeRate: booking.exchangeRate,
        previousRateType: booking.rateType,
        newQuoteAmount,
        difference: Math.round((newQuoteAmount - previousQuoteAmount + Number.EPSILON) * 100) / 100,
        currency: 'GHS', reason, clientAccepted: true, acceptanceChannel: input.acceptanceChannel,
        acceptedAt: now, recordedAt: now, actor: adminUsername, idempotencyKey, requestFingerprint
      };
      // Once ledger events exist, derive cash totals from the immutable event
      // history rather than mutable booking summary fields. Legacy bookings with
      // no ledger history retain their existing projection until first ledger write.
      const ledgerSnapshot = await transaction.get(
        firestore.collection('financialEvents').where('bookingId', '==', bookingId)
      );
      let collected: number;
      let refunded: number;
      if (ledgerSnapshot.empty) {
        collected = roundNonNegativeMoney(
          Number(booking.depositAmount || 0) + Number(booking.additionalPayment || 0) + Number(booking.finalPayment || 0),
          'Collected total'
        );
        refunded = roundNonNegativeMoney(booking.refundAmount || 0, 'Refund total');
      } else {
        const ledgerRows = ledgerSnapshot.docs.map((doc: any) => doc.data() as FinancialEvent);
        collected = roundNonNegativeMoney(ledgerRows
          .filter(event => event.eventType === 'payment' || event.eventType === 'opening_balance')
          .reduce((sum, event) => sum + Number(event.amount || 0), 0), 'Ledger collected total');
        refunded = roundNonNegativeMoney(ledgerRows
          .filter(event => event.eventType === 'refund')
          .reduce((sum, event) => sum + Number(event.amount || 0), 0), 'Ledger refunded total');
      }
      if (refunded > collected) {
        const error: any = new Error('Recorded refunds exceed the ledger collected total. Quote amendment was not committed.');
        error.code = 'FINANCIAL_HISTORY_INCONSISTENT';
        throw error;
      }
      const totalPaid = Math.max(0, Math.round((collected - refunded + Number.EPSILON) * 100) / 100);
      const audit = this.buildAuditLog('Booking Quote Amended', adminUsername, 'booking', bookingId, 'Changed agreed quote for ' + booking.bookingReference + ' from GH₵' + previousQuoteAmount.toFixed(2) + ' to GH₵' + newQuoteAmount.toFixed(2) + '. Reason: ' + reason + '. Client accepted via ' + input.acceptanceChannel + '.');
      transaction.create(amendmentRef, sanitizeForFirestore(amendment));
      transaction.update(bookingRef, {
        quoteAmount: newQuoteAmount,
        originalAmount: null, originalCurrency: null, exchangeRate: null, rateType: null, convertedAt: null,
        totalPaid,
        flaggedOverpayment: newQuoteAmount > 0 && totalPaid > newQuoteAmount,
        paymentStatus: derivePaymentStatus(newQuoteAmount, collected, refunded, Number(booking.depositAmount || 0)),
        updatedAt: now
      });
      transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      return amendment;
    });
  }
  public async updateBooking(id: string, updates: Partial<Booking>, adminUsername: string): Promise<Booking | null> {
    const editableUpdates: Partial<Booking> = {};
    const editableFields: Array<keyof Booking> = [
      'serviceId', 'serviceTitle', 'date', 'time', 'location',
      'quoteAmount', 'originalAmount', 'originalCurrency', 'exchangeRate',
      'rateType', 'convertedAt', 'depositAmount', 'additionalPayment',
      'finalPayment', 'refundAmount', 'bookingStatus', 'notes'
    ];
    for (const field of editableFields) {
      if (Object.prototype.hasOwnProperty.call(updates, field)) {
        (editableUpdates as any)[field] = (updates as any)[field];
      }
    }

    // Firestore-backed instances must transact booking lifecycle writes with ledger writes.
    if (this.firestore && this.firestoreAvailable) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const bookingRef = firestore.collection('bookings').doc(id);
        const bookingSnap = await transaction.get(bookingRef);
        if (!bookingSnap.exists) return null;
        const booking = bookingSnap.data() as Booking;
        const financialFields: Array<keyof Booking> = [
          'quoteAmount', 'originalAmount', 'originalCurrency', 'exchangeRate',
          'rateType', 'convertedAt', 'depositAmount', 'additionalPayment',
          'finalPayment', 'refundAmount'
        ];
        const changesFinancialFields = financialFields.some(field =>
          Object.prototype.hasOwnProperty.call(editableUpdates, field) &&
          (editableUpdates as any)[field] !== (booking as any)[field]
        );
        const quoteFields: Array<keyof Booking> = ['quoteAmount', 'originalAmount', 'originalCurrency', 'exchangeRate', 'rateType', 'convertedAt'];
        const changesQuoteFields = quoteFields.some(field =>
          Object.prototype.hasOwnProperty.call(editableUpdates, field) &&
          (editableUpdates as any)[field] !== (booking as any)[field]
        );
        if (changesFinancialFields) {
          const ledgerEvents = await transaction.get(
            firestore.collection('financialEvents').where('bookingId', '==', id).limit(1)
          );
          if (!ledgerEvents.empty) {
            const error: any = new Error('Financial fields are locked after ledger initialization. Record payments and refunds through the append-only ledger.');
            error.code = 'FINANCIAL_RECORD_LOCKED';
            throw error;
          }
        }
        const merged: Booking = {
          ...booking, ...editableUpdates,
          id: booking.id, bookingReference: booking.bookingReference,
          clientId: booking.clientId, createdAt: booking.createdAt
        };
        const allowedBookingStatuses: BookingStatus[] = ['Inquiry', 'Quoted', 'Awaiting Deposit', 'Confirmed', 'In Progress', 'Completed', 'Cancelled'];
        if (!isValidDateOnly(merged.date)) {
          const error: any = new Error('Booking date must be a valid YYYY-MM-DD date.');
          error.code = 'INVALID_FINANCIAL_VALUE';
          throw error;
        }
        if (!allowedBookingStatuses.includes(merged.bookingStatus)) {
          const error: any = new Error('Invalid booking status.');
          error.code = 'INVALID_FINANCIAL_VALUE';
          throw error;
        }
        if (merged.originalAmount !== undefined && merged.originalAmount !== null) {
          merged.originalAmount = roundNonNegativeMoney(merged.originalAmount, 'Original amount');
        }
        merged.exchangeRate = normalizeExchangeRate(merged.exchangeRate);
        assertNoFinancialHistoryRegression(booking, merged);
        const quote = roundNonNegativeMoney(merged.quoteAmount, 'Quote amount');
        const deposit = roundNonNegativeMoney(merged.depositAmount, 'Deposit amount');
        const additional = roundNonNegativeMoney(merged.additionalPayment, 'Additional payment');
        const finalP = roundNonNegativeMoney(merged.finalPayment, 'Final payment');
        const refund = roundNonNegativeMoney(merged.refundAmount, 'Refund amount');
        const collected = Math.round((deposit + additional + finalP + Number.EPSILON) * 100) / 100;
        if (refund > collected) {
          const error: any = new Error('Refund amount cannot exceed the total amount collected.');
          error.code = 'INVALID_FINANCIAL_VALUE';
          throw error;
        }
        if (changesQuoteFields) {
          const error: any = new Error('Booking quotes must be changed through the client-approved quote amendment workflow.');
          error.code = 'QUOTE_AMENDMENT_REQUIRED';
          throw error;
        }
        const totalPaid = Math.max(0, Math.round((collected - refund + Number.EPSILON) * 100) / 100);
        merged.quoteAmount = quote;
        merged.depositAmount = deposit;
        merged.additionalPayment = additional;
        merged.finalPayment = finalP;
        merged.refundAmount = refund;
        merged.totalPaid = totalPaid;
        merged.flaggedOverpayment = quote > 0 && totalPaid > quote;
        merged.paymentStatus = derivePaymentStatus(quote, collected, refund, deposit);
        merged.updatedAt = new Date().toISOString();

        let clientRef: any = null;
        let clientSnap: any = null;
        if (booking.clientId) {
          clientRef = firestore.collection('clients').doc(booking.clientId);
          clientSnap = await transaction.get(clientRef);
          if (!clientSnap.exists) {
            const error: any = new Error('Associated client record is missing; booking update was not committed.');
            error.code = 'RECORD_NOT_FOUND';
            throw error;
          }
        }
        const audit = this.buildAuditLog('Booking Updated', adminUsername, 'booking', booking.id, 'Updated booking ' + booking.bookingReference);
        transaction.set(bookingRef, sanitizeForFirestore(merged));
        if (clientRef && clientSnap) {
          const client = clientSnap.data() as Client;
          const completedDelta = (booking.bookingStatus !== 'Completed' && merged.bookingStatus === 'Completed') ? 1
            : (booking.bookingStatus === 'Completed' && merged.bookingStatus !== 'Completed') ? -1 : 0;
          transaction.update(clientRef, {
            totalRevenue: Math.max(0, Math.round(((client.totalRevenue || 0) + (totalPaid - Number(booking.totalPaid || 0)) + Number.EPSILON) * 100) / 100),
            completedShootsCount: Math.max(0, (client.completedShootsCount || 0) + completedDelta),
            updatedAt: merged.updatedAt
          });
        }
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return merged;
      });
    }

    const db = this.getDB();
    const ref = db.collection('bookings').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return null;

    const booking = snap.data() as Booking;
    const financialFields: Array<keyof Booking> = [
      'quoteAmount', 'originalAmount', 'originalCurrency', 'exchangeRate',
      'rateType', 'convertedAt', 'depositAmount', 'additionalPayment',
      'finalPayment', 'refundAmount'
    ];
    const changesFinancialFields = financialFields.some(field =>
      Object.prototype.hasOwnProperty.call(editableUpdates, field) &&
      (editableUpdates as any)[field] !== (booking as any)[field]
    );
    const quoteFields: Array<keyof Booking> = ['quoteAmount', 'originalAmount', 'originalCurrency', 'exchangeRate', 'rateType', 'convertedAt'];
    const changesQuoteFields = quoteFields.some(field =>
      Object.prototype.hasOwnProperty.call(editableUpdates, field) &&
      (editableUpdates as any)[field] !== (booking as any)[field]
    );
    if (changesFinancialFields) {
      const ledgerEvents = this.firestore && this.firestoreAvailable
        ? await this.firestore.collection('financialEvents').where('bookingId', '==', id).limit(1).get()
        : { empty: !((this.localStore as any).financialEvents || []).some((event: any) => event.bookingId === id) };
      if (!ledgerEvents.empty) {
        const error: any = new Error('Financial fields are locked after ledger initialization. Record payments and refunds through the append-only ledger.');
        error.code = 'FINANCIAL_RECORD_LOCKED';
        throw error;
      }
    }
    const oldStatus = booking.bookingStatus;
    const oldPaid = Number.isFinite(Number(booking.totalPaid)) ? Number(booking.totalPaid) : 0;

    const merged = {
      ...booking,
      ...editableUpdates,
      id: booking.id,
      bookingReference: booking.bookingReference,
      clientId: booking.clientId,
      createdAt: booking.createdAt
    };
    const allowedBookingStatuses: BookingStatus[] = ['Inquiry', 'Quoted', 'Awaiting Deposit', 'Confirmed', 'In Progress', 'Completed', 'Cancelled'];
    if (!isValidDateOnly(merged.date)) {
      const error: any = new Error('Booking date must be a valid YYYY-MM-DD date.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    if (!allowedBookingStatuses.includes(merged.bookingStatus)) {
      const error: any = new Error('Invalid booking status.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    if (merged.originalAmount !== undefined && merged.originalAmount !== null) {
      merged.originalAmount = roundNonNegativeMoney(merged.originalAmount, 'Original amount');
    }
    merged.exchangeRate = normalizeExchangeRate(merged.exchangeRate);

    // Recalculate financial breakdown
    assertNoFinancialHistoryRegression(booking, merged);
    const quote = roundNonNegativeMoney(merged.quoteAmount, 'Quote amount');
    const deposit = roundNonNegativeMoney(merged.depositAmount, 'Deposit amount');
    const additional = roundNonNegativeMoney(merged.additionalPayment, 'Additional payment');
    const finalP = roundNonNegativeMoney(merged.finalPayment, 'Final payment');
    const refund = roundNonNegativeMoney(merged.refundAmount, 'Refund amount');
    const collected = Math.round((deposit + additional + finalP + Number.EPSILON) * 100) / 100;
    if (refund > collected) {
      const error: any = new Error('Refund amount cannot exceed the total amount collected.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const totalPaid = Math.max(0, Math.round((collected - refund + Number.EPSILON) * 100) / 100);

    merged.quoteAmount = quote;
    merged.depositAmount = deposit;
    merged.additionalPayment = additional;
    merged.finalPayment = finalP;
    merged.refundAmount = refund;
    merged.totalPaid = totalPaid;
    merged.flaggedOverpayment = quote > 0 && totalPaid > quote;

    merged.paymentStatus = derivePaymentStatus(quote, collected, refund, deposit);

    merged.updatedAt = new Date().toISOString();

    let clientRef: any = null;
    let clientSnap: any = null;
    if (booking.clientId) {
      clientRef = db.collection('clients').doc(booking.clientId);
      clientSnap = await clientRef.get();
      if (!clientSnap.exists) {
        const error: any = new Error('Associated client record is missing; booking update was not committed.');
        error.code = 'RECORD_NOT_FOUND';
        throw error;
      }
    }

    await ref.set(sanitizeForFirestore(merged));

    // Recalculate client completed stats and total revenue
    if (clientRef && clientSnap) {
        const client = clientSnap.data() as Client;
        let completedShootsCount = client.completedShootsCount || 0;
        if (oldStatus !== 'Completed' && merged.bookingStatus === 'Completed') {
          completedShootsCount += 1;
        } else if (oldStatus === 'Completed' && merged.bookingStatus !== 'Completed') {
          completedShootsCount = Math.max(0, completedShootsCount - 1);
        }

        const totalRevenue = Math.max(0, (client.totalRevenue || 0) + (totalPaid - oldPaid));
        await clientRef.update({
          totalRevenue,
          completedShootsCount,
          updatedAt: new Date().toISOString()
        });
    }

    await this.addAuditLog('Booking Updated', adminUsername, 'booking', booking.id, `Updated booking ${booking.bookingReference}`);
    return merged;
  }

  public async deleteBooking(id: string, adminUsername: string): Promise<boolean> {
    // Firestore-backed instances must transact deletion with ledger writes.
    if (this.firestore && this.firestoreAvailable) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const bookingRef = firestore.collection('bookings').doc(id);
        const bookingSnap = await transaction.get(bookingRef);
        if (!bookingSnap.exists) return false;
        const booking = bookingSnap.data() as Booking;
        const quoteAmendments = await transaction.get(
          firestore.collection('bookingQuoteAmendments').where('bookingId', '==', id).limit(1)
        );
        if (!quoteAmendments.empty) {
          const error: any = new Error('This booking has an agreed-quote amendment history and cannot be deleted. Cancel or archive it instead so the approval history remains intact.');
          error.code = 'FINANCIAL_RECORD_LOCKED';
          throw error;
        }
        const ledgerEvents = await transaction.get(
          firestore.collection('financialEvents').where('bookingId', '==', id).limit(1)
        );
        if (!ledgerEvents.empty) {
          const error: any = new Error('This booking has append-only financial ledger history and cannot be deleted. Cancel or update it instead.');
          error.code = 'FINANCIAL_RECORD_LOCKED';
          throw error;
        }
        const financialHistory = [
          booking.quoteAmount, booking.originalAmount, booking.depositAmount,
          booking.additionalPayment, booking.finalPayment, booking.refundAmount,
          booking.totalPaid
        ].some((value) => {
          if (value === undefined || value === null) return false;
          const amount = Number(value);
          return !Number.isFinite(amount) || amount !== 0;
        }) || ['Deposit Paid', 'Partially Paid', 'Paid', 'Refunded'].includes(booking.paymentStatus);

        if (financialHistory) {
          const error: any = new Error('This booking has a quote or payment history and cannot be deleted. Cancel or update it instead so the financial ledger remains intact.');
          error.code = 'FINANCIAL_RECORD_LOCKED';
          throw error;
        }

        if (!booking.clientId) {
          const error: any = new Error('This legacy booking has no stable client link. Review and explicitly resolve its client association before deleting it; no records were changed.');
          error.code = 'CLIENT_LINK_REVIEW_REQUIRED';
          throw error;
        }
        let clientRef: any = null;
        let clientSnap: any = null;
        let remainingBookings: Booking[] = [];
        if (booking.clientId) {
          clientRef = firestore.collection('clients').doc(booking.clientId);
          clientSnap = await transaction.get(clientRef);
          if (!clientSnap.exists) {
            const error: any = new Error('Associated client record is missing; booking deletion was not committed.');
            error.code = 'RECORD_NOT_FOUND';
            throw error;
          }
          const allBookings = await transaction.get(firestore.collection('bookings'));
          const client = clientSnap.data() as Client;
          const clientEmail = (client.email || '').trim().toLowerCase();
          const clientPhone = (client.phone || '').replace(/[^0-9]/g, '');
          const legacyCandidates = allBookings.docs
            .filter((doc: any) => doc.id !== id)
            .map((doc: any) => doc.data() as Booking)
            .filter((item: Booking) => !item.clientId && (
              (clientEmail && (item.clientEmail || '').trim().toLowerCase() === clientEmail) ||
              (clientPhone && (item.clientPhone || '').replace(/[^0-9]/g, '') === clientPhone)
            ));
          if (legacyCandidates.length > 0) {
            const error: any = new Error('Other legacy bookings may belong to this client but have no stable client link. Review those records before deleting or recalculating client totals; no records were changed.');
            error.code = 'CLIENT_LINK_REVIEW_REQUIRED';
            throw error;
          }
          remainingBookings = allBookings.docs
            .filter((doc: any) => doc.id !== id)
            .map((doc: any) => doc.data() as Booking)
            .filter((item: Booking) => item.clientId === client.id);
        }

        const audit = this.buildAuditLog('Booking Deleted', adminUsername, 'booking', id, 'Deleted booking ' + booking.bookingReference);
        transaction.delete(bookingRef);
        if (clientRef && clientSnap) {
          transaction.update(clientRef, {
            bookingsCount: remainingBookings.length,
            completedShootsCount: remainingBookings.filter(item => item.bookingStatus === 'Completed').length,
            totalRevenue: Math.round((remainingBookings.reduce((sum, item) => sum + Number(item.totalPaid || 0), 0) + Number.EPSILON) * 100) / 100,
            updatedAt: new Date().toISOString()
          });
        }
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }

    const db = this.getDB();
    const ref = db.collection('bookings').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;

    const booking = snap.data() as Booking;
    const quoteAmendments = await db.collection('bookingQuoteAmendments').where('bookingId', '==', id).limit(1).get();
    if (!quoteAmendments.empty) {
      const error: any = new Error('This booking has an agreed-quote amendment history and cannot be deleted. Cancel or archive it instead so the approval history remains intact.');
      error.code = 'FINANCIAL_RECORD_LOCKED';
      throw error;
    }
    const financialHistory = [
      booking.quoteAmount, booking.originalAmount, booking.depositAmount,
      booking.additionalPayment, booking.finalPayment, booking.refundAmount,
      booking.totalPaid
    ].some((value) => {
      if (value === undefined || value === null) return false;
      const amount = Number(value);
      return !Number.isFinite(amount) || amount !== 0;
    }) || ['Deposit Paid', 'Partially Paid', 'Paid', 'Refunded'].includes(booking.paymentStatus);

    if (financialHistory) {
      const error: any = new Error('This booking has a quote or payment history and cannot be deleted. Cancel or update it instead so the financial ledger remains intact.');
      error.code = 'FINANCIAL_RECORD_LOCKED';
      throw error;
    }

    let clientRef: any = null;
    let clientSnap: any = null;
    if (!booking.clientId) {
      const error: any = new Error('This legacy booking has no stable client link. Review and explicitly resolve its client association before deleting it; no records were changed.');
      error.code = 'CLIENT_LINK_REVIEW_REQUIRED';
      throw error;
    }
    clientRef = db.collection('clients').doc(booking.clientId);
    clientSnap = await clientRef.get();
    if (!clientSnap.exists) {
      const error: any = new Error('Associated client record is missing; booking deletion was not committed.');
      error.code = 'RECORD_NOT_FOUND';
      throw error;
    }
    const client = clientSnap.data() as Client;
    const allBookingsSnaps = await db.collection('bookings').get();
    const legacyCandidates = allBookingsSnaps.docs
      .filter(d => d.id !== id)
      .map(d => d.data() as Booking)
      .filter(b => !b.clientId && (
        ((client.email || '').trim().toLowerCase() && (b.clientEmail || '').trim().toLowerCase() === (client.email || '').trim().toLowerCase()) ||
        ((client.phone || '').replace(/[^0-9]/g, '') && (b.clientPhone || '').replace(/[^0-9]/g, '') === (client.phone || '').replace(/[^0-9]/g, ''))
      ));
    if (legacyCandidates.length > 0) {
      const error: any = new Error('Other legacy bookings may belong to this client but have no stable client link. Review those records before deleting or recalculating client totals; no records were changed.');
      error.code = 'CLIENT_LINK_REVIEW_REQUIRED';
      throw error;
    }
    await ref.delete();

    // Recalculate only from records with an explicit, stable clientId.
    const remaining = allBookingsSnaps.docs
      .filter(d => d.id !== id)
      .map(d => d.data() as Booking)
      .filter(b => b.clientId === client.id);
    const bookingsCount = remaining.length;
    const completedShootsCount = remaining.filter(b => b.bookingStatus === 'Completed').length;
    const totalRevenue = Math.round((remaining.reduce((sum, b) => sum + Number(b.totalPaid || 0), 0) + Number.EPSILON) * 100) / 100;
    await clientRef.update({
      bookingsCount,
      completedShootsCount,
      totalRevenue,
      updatedAt: new Date().toISOString()
    });

    await this.addAuditLog('Booking Deleted', adminUsername, 'booking', id, `Deleted booking ${booking.bookingReference}`);
    return true;
  }

  // ==================== CLIENTS ====================
  public async getClients(search?: string): Promise<Client[]> {
    const db = this.getDB();
    const snaps = await db.collection('clients').get();
    let clients = snaps.docs.map(d => d.data() as Client);

    return clients.filter(c => {
      if (!search) return true;
      const q = search.toLowerCase();
      return (
        (c.name && c.name.toLowerCase().includes(q)) ||
        (c.email && c.email.toLowerCase().includes(q)) ||
        (c.phone && c.phone.includes(q)) ||
        (c.notes && c.notes.toLowerCase().includes(q))
      );
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }

  public async getClientById(id: string): Promise<{ client: Client; inquiries: Inquiry[]; bookings: Booking[] } | null> {
    const db = this.getDB();
    const clientSnap = await db.collection('clients').doc(id).get();
    if (!clientSnap.exists) return null;

    const client = clientSnap.data() as Client;
    const [inqSnaps, bkSnaps] = await Promise.all([
      db.collection('inquiries').get(),
      db.collection('bookings').get()
    ]);

    const inquiries = inqSnaps.docs
      .map(d => d.data() as Inquiry)
      .filter(i => i.clientId === id)
      .sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());

    const bookings = bkSnaps.docs
      .map(d => d.data() as Booking)
      .filter(b => b.clientId === id)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    return { client, inquiries, bookings };
  }

  public async updateClient(id: string, updates: Partial<Client>, adminUsername: string): Promise<Client | null> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('clients').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return null;
        const client = snap.data() as Client;
        const allClients = await transaction.get(firestore.collection('clients'));
        const candidate = { ...client, ...updates } as Client;
        assertClientIdentityAvailable(allClients.docs.filter((doc: any) => doc.id !== id), String(candidate.email || ''), String(candidate.phone || ''));
        // Client profile edits must not let a request overwrite system-maintained
        // booking counts or financial aggregates.
        const profileUpdates: Partial<Pick<Client, 'name' | 'email' | 'phone' | 'whatsapp' | 'notes'>> = {};
        for (const key of ['name', 'email', 'phone', 'whatsapp', 'notes'] as const) {
          if (updates[key] !== undefined) {
            (profileUpdates as any)[key] = typeof updates[key] === 'string' ? updates[key]!.trim() : updates[key];
          }
        }
        const sanitized = sanitizeForFirestore({ ...profileUpdates, updatedAt: new Date().toISOString() });
        const audit = this.buildAuditLog(
          'Client Profile Updated', adminUsername, 'client', id,
          'Updated client profile ' + client.name
        );
        transaction.update(ref, sanitized);
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return { ...client, ...sanitized };
      });
    }
    const db = this.getDB();
    const ref = db.collection('clients').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return null;

    const client = snap.data() as Client;
    const allClients = await db.collection('clients').get();
    const candidate = { ...client, ...updates } as Client;
    resolveClientIdentityMatch(allClients.docs.filter((doc: any) => doc.id !== id), String(candidate.email || ''), String(candidate.phone || ''));
    const profileUpdates: Partial<Pick<Client, 'name' | 'email' | 'phone' | 'whatsapp' | 'notes'>> = {};
    for (const key of ['name', 'email', 'phone', 'whatsapp', 'notes'] as const) {
      if (updates[key] !== undefined) {
        (profileUpdates as any)[key] = typeof updates[key] === 'string' ? updates[key]!.trim() : updates[key];
      }
    }
    const sanitized = sanitizeForFirestore({ ...profileUpdates, updatedAt: new Date().toISOString() });
    await ref.update(sanitized);

    const updated = { ...client, ...sanitized };
    await this.addAuditLog('Client Profile Updated', adminUsername, 'client', id, `Updated client ${client.name}`);
    return updated;
  }

  // ==================== PORTFOLIO ====================
  public async getPortfolio(includeUnpublished: boolean = false): Promise<PortfolioItem[]> {
    const db = this.getDB();
    const snaps = await db.collection('portfolio').get();
    let items = snaps.docs.map(d => d.data() as (PortfolioItem & { isPublished?: boolean; order: number }));

    if (!includeUnpublished) {
      items = items.filter(i => i.isPublished !== false);
    }
    return items.sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  public async addPortfolioItem(item: Partial<PortfolioItem>, adminUsername: string): Promise<PortfolioItem> {
    const id = `photo_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const snaps = await transaction.get(firestore.collection('portfolio'));
        const newItem = {
          id, title: item.title || 'Untitled Exposure', category: item.category || 'editorial',
          categoryLabel: item.categoryLabel || 'Editorial', image: item.image || '',
          thumbnail: item.thumbnail || item.image || '', alt: item.alt || item.title || 'Nineties Shots photograph',
          location: item.location || '', date: item.date || '2026', description: item.description || '',
          featured: item.featured ?? true, orientation: item.orientation || 'portrait',
          aspectRatio: item.aspectRatio || '4/5', cameraSettings: item.cameraSettings || {},
          isHero: false, isPublished: true, order: snaps.size
        };
        const audit = this.buildAuditLog('Portfolio Photo Added', adminUsername, 'portfolio', id, 'Added photograph: ' + newItem.title);
        transaction.set(firestore.collection('portfolio').doc(id), sanitizeForFirestore(newItem));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return newItem;
      });
    }
    const db = this.getDB();
    const snaps = await db.collection('portfolio').get();

    const newItem = {
      id,
      title: item.title || 'Untitled Exposure',
      category: item.category || 'editorial',
      categoryLabel: item.categoryLabel || 'Editorial',
      image: item.image || '',
      thumbnail: item.thumbnail || item.image || '',
      alt: item.alt || item.title || 'Nineties Shots photograph',
      location: item.location || '',
      date: item.date || '2026',
      description: item.description || '',
      featured: item.featured ?? true,
      orientation: item.orientation || 'portrait',
      aspectRatio: item.aspectRatio || '4/5',
      cameraSettings: item.cameraSettings || {},
      isHero: false,
      isPublished: true,
      order: snaps.size
    };

    await db.collection('portfolio').doc(id).set(sanitizeForFirestore(newItem));
    await this.addAuditLog('Portfolio Photo Added', adminUsername, 'portfolio', id, `Added photograph "${newItem.title}"`);
    return newItem;
  }

  public async updatePortfolioItem(
    id: string,
    updates: Partial<PortfolioItem & { isPublished?: boolean; isHero?: boolean; order?: number }>,
    adminUsername: string
  ): Promise<PortfolioItem | null> {
    const portfolioUpdates: Record<string, unknown> = {};
    for (const key of ['title', 'category', 'categoryLabel', 'image', 'thumbnail', 'alt', 'location', 'date', 'description', 'featured', 'orientation', 'aspectRatio', 'cameraSettings', 'isPublished', 'order'] as const) {
      if (updates[key] !== undefined) portfolioUpdates[key] = updates[key];
    }
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('portfolio').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return null;
        const item = snap.data() as PortfolioItem;
        const audit = this.buildAuditLog('Portfolio Photo Updated', adminUsername, 'portfolio', id, 'Updated photograph: ' + item.title);
        transaction.update(ref, sanitizeForFirestore(portfolioUpdates));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return { ...item, ...portfolioUpdates };
      });
    }
    const db = this.getDB();
    const ref = db.collection('portfolio').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return null;

    const item = snap.data() as PortfolioItem;
    await ref.update(sanitizeForFirestore(portfolioUpdates));
    const updated = { ...item, ...portfolioUpdates };

    await this.addAuditLog('Portfolio Photo Updated', adminUsername, 'portfolio', id, `Updated photograph "${item.title}"`);

    // Safe media replacement cleanup: if image URL changed, check if old image is orphaned
    if (updates.image && updates.image !== item.image && item.image) {
      try {
        const remaining = await this.getPortfolio();
        const otherRef = remaining.find(p => p.id !== id && (p.image === item.image || p.thumbnail === item.image));
        if (!otherRef) {
          await deleteStorageImage(item.image);
        }
      } catch (err: any) {
        console.warn('[Storage] Replacement cleanup notice:', err.message);
      }
    }

    return updated;
  }

  public async deletePortfolioItem(id: string, adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      const removed = await this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('portfolio').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return null;
        const item = snap.data() as PortfolioItem & { isHero?: boolean };
        let portfolioSnap: any = null;
        const settingsRef = firestore.collection('settings').doc('global');
        const settingsSnap = await transaction.get(settingsRef);
        let currentHeroes: any = null;
        const isSelectedHero = Boolean(item.isHero || (settingsSnap.exists && settingsSnap.data().heroImage === item.image));
        if (isSelectedHero) {
          portfolioSnap = await transaction.get(firestore.collection('portfolio'));
          currentHeroes = await transaction.get(firestore.collection('portfolio').where('isHero', '==', true));
          if (currentHeroes.size > 497) throw new Error('Too many existing hero flags to update safely.');
        }
        const audit = this.buildAuditLog('Portfolio Photo Deleted', adminUsername, 'portfolio', id, 'Deleted photograph: ' + item.title);
        transaction.delete(ref);
        if (isSelectedHero && settingsSnap?.exists) {
          const fallback = portfolioSnap.docs.find((doc: any) => doc.id !== id && doc.data().image);
          currentHeroes.docs.forEach((doc: any) => {
            if (doc.id !== id && (!fallback || doc.id !== fallback.id)) transaction.update(doc.ref, { isHero: false });
          });
          if (fallback) {
            transaction.update(fallback.ref, { isHero: true });
            transaction.update(settingsSnap.ref, { heroImage: fallback.data().image || '', heroAlt: fallback.data().alt || '' });
          } else {
            transaction.update(settingsSnap.ref, { heroImage: '', heroAlt: '' });
          }
        }
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return item;
      });
      if (!removed) return false;
      if (removed.image) {
        try {
          const remaining = await this.getPortfolio();
          if (!remaining.some(p => p.image === removed.image || p.thumbnail === removed.image)) await deleteStorageImage(removed.image);
        } catch (err: any) {
          console.warn('[Storage] Delete cleanup notice:', err.message);
        }
      }
      return true;
    }
    const db = this.getDB();
    const ref = db.collection('portfolio').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;

    const item = snap.data() as PortfolioItem;
    await ref.delete();
    await this.addAuditLog('Portfolio Photo Deleted', adminUsername, 'portfolio', id, `Deleted photograph "${item.title}"`);

    // Safe media cleanup: remove storage object if not referenced by any other item
    if (item.image) {
      try {
        const remaining = await this.getPortfolio();
        const otherRef = remaining.find(p => p.id !== id && (p.image === item.image || p.thumbnail === item.image));
        if (!otherRef) {
          await deleteStorageImage(item.image);
        }
      } catch (err: any) {
        console.warn('[Storage] Delete cleanup notice:', err.message);
      }
    }

    return true;
  }

  public async setHeroImage(id: string, adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const targetRef = firestore.collection('portfolio').doc(id);
        const settingsRef = firestore.collection('settings').doc('global');
        const [targetSnap, currentHeroes, settingsSnap] = await Promise.all([
          transaction.get(targetRef),
          transaction.get(firestore.collection('portfolio').where('isHero', '==', true)),
          transaction.get(settingsRef)
        ]);
        if (!targetSnap.exists) return false;
        if (!settingsSnap.exists) {
          const error: any = new Error('Settings record does not exist.');
          error.code = 'RECORD_NOT_FOUND';
          throw error;
        }
        if (currentHeroes.size > 497) throw new Error('Too many existing hero flags to update safely.');
        const targetItem = targetSnap.data() as PortfolioItem;
        currentHeroes.docs.forEach((doc: any) => {
          if (doc.id !== id) transaction.update(doc.ref, { isHero: false });
        });
        transaction.update(targetRef, { isHero: true });
        transaction.update(settingsRef, { heroImage: targetItem.image, heroAlt: targetItem.alt });
        const audit = this.buildAuditLog('Hero Image Changed', adminUsername, 'settings', id, 'Set homepage hero to: ' + targetItem.title);
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }
    const db = this.getDB();
    const targetRef = db.collection('portfolio').doc(id);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) return false;

    const targetItem = targetSnap.data() as PortfolioItem;
    const portfolioSnaps = await db.collection('portfolio').get();

    const batch = db.batch();
    portfolioSnaps.docs.forEach(d => {
      batch.update(d.ref, { isHero: d.id === id });
    });

    batch.update(db.collection('settings').doc('global'), {
      heroImage: targetItem.image,
      heroAlt: targetItem.alt
    });

    await batch.commit();
    await this.addAuditLog('Hero Image Changed', adminUsername, 'settings', id, `Set homepage hero to "${targetItem.title}"`);
    return true;
  }

  public async setPhotographerPortrait(url: string, alt: string, adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const settingsRef = firestore.collection('settings').doc('global');
        const settingsSnap = await transaction.get(settingsRef);
        if (!settingsSnap.exists) {
          const error: any = new Error('Settings record does not exist.');
          error.code = 'RECORD_NOT_FOUND';
          throw error;
        }
        const updates: Record<string, string> = { photographerPortrait: url };
        if (alt) updates.photographerPortraitAlt = alt;
        const audit = this.buildAuditLog('Photographer Portrait Changed', adminUsername, 'settings', 'portrait', 'Updated About page portrait photograph');
        transaction.update(settingsRef, updates);
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }
    const db = this.getDB();
    const settingsRef = db.collection('settings').doc('global');
    const updates: Record<string, string> = { photographerPortrait: url };
    if (alt) updates.photographerPortraitAlt = alt;

    await settingsRef.update(updates);
    await this.addAuditLog('Photographer Portrait Changed', adminUsername, 'settings', 'portrait', 'Updated About page portrait photograph');
    return true;
  }

  // ==================== SERVICES ====================
  public async getServices(includeDisabled: boolean = false): Promise<ServiceItem[]> {
    const db = this.getDB();
    const snaps = await db.collection('services').get();
    let list = snaps.docs.map(d => d.data() as (ServiceItem & { isEnabled?: boolean; order: number }));

    if (!includeDisabled) {
      list = list.filter(s => s.isEnabled !== false);
    }
    return list.sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  public async addService(
    service: Partial<ServiceItem & { isEnabled?: boolean; quoteRangeText?: string }>,
    adminUsername: string
  ): Promise<ServiceItem> {
    const id = `srv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const baseService = {
      id,
      title: service.title || 'New Service',
      category: service.category || 'editorial',
      tagline: service.tagline || '',
      description: service.description || '',
      highlights: service.highlights || [],
      deliverables: service.deliverables || [],
      sampleImage: service.sampleImage || '',
      isEnabled: service.isEnabled ?? true,
      quoteRangeText: service.quoteRangeText || 'Custom Scoping'
    };

    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const services = await transaction.get(firestore.collection('services'));
        const newService = { ...baseService, order: services.size };
        const audit = this.buildAuditLog('Service Added', adminUsername, 'service', id, `Added service "${newService.title}"`);
        transaction.set(firestore.collection('services').doc(id), sanitizeForFirestore(newService));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return newService;
      });
    }

    const db = this.getDB();
    const snaps = await db.collection('services').get();
    const newService = { ...baseService, order: snaps.size };
    await db.collection('services').doc(id).set(sanitizeForFirestore(newService));
    await this.addAuditLog('Service Added', adminUsername, 'service', id, `Added service "${newService.title}"`);
    return newService;
  }

  public async updateService(
    id: string,
    updates: Partial<ServiceItem & { isEnabled?: boolean; quoteRangeText?: string }>,
    adminUsername: string
  ): Promise<ServiceItem | null> {
    const serviceUpdates: Record<string, unknown> = {};
    for (const key of ['title', 'category', 'tagline', 'description', 'highlights', 'deliverables', 'sampleImage', 'isEnabled', 'quoteRangeText', 'order'] as const) {
      if (updates[key] !== undefined) serviceUpdates[key] = updates[key];
    }
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('services').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return null;
        const serviceRecord = snap.data() as ServiceItem;
        const updated = { ...serviceRecord, ...serviceUpdates };
        const audit = this.buildAuditLog('Service Updated', adminUsername, 'service', id, `Updated service "${serviceRecord.title}"`);
        transaction.update(ref, sanitizeForFirestore(serviceUpdates));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return updated;
      });
    }

    const db = this.getDB();
    const ref = db.collection('services').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return null;
    const srv = snap.data() as ServiceItem;
    await ref.update(sanitizeForFirestore(serviceUpdates));
    const updated = { ...srv, ...serviceUpdates };
    await this.addAuditLog('Service Updated', adminUsername, 'service', id, `Updated service "${srv.title}"`);
    return updated;
  }

  public async deleteService(id: string, adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('services').doc(id);
        const snap = await transaction.get(ref);
        if (!snap.exists) return false;
        const serviceRecord = snap.data() as ServiceItem;
        const audit = this.buildAuditLog('Service Deleted', adminUsername, 'service', id, `Deleted service "${serviceRecord.title}"`);
        transaction.delete(ref);
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return true;
      });
    }

    const db = this.getDB();
    const ref = db.collection('services').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;
    const srv = snap.data() as ServiceItem;
    await ref.delete();
    await this.addAuditLog('Service Deleted', adminUsername, 'service', id, `Deleted service "${srv.title}"`);
    return true;
  }

  // ==================== SETTINGS ====================
  public async getSettings(): Promise<DatabaseSchema['settings']> {
    const db = this.getDB();
    const snap = await db.collection('settings').doc('global').get();
    if (snap.exists) {
      return snap.data() as DatabaseSchema['settings'];
    }
    const def = getDefaultSettings();
    await db.collection('settings').doc('global').set(sanitizeForFirestore(def));
    return def;
  }

  public async updateSettings(updates: Partial<DatabaseSchema['settings']>, adminUsername: string): Promise<DatabaseSchema['settings']> {
    const settingsUpdates: Record<string, unknown> = {};
    for (const key of ['brandName', 'tagline', 'phone', 'whatsappNumber', 'whatsappDefaultMessage', 'email', 'location', 'availabilityNotice', 'heroImage', 'heroAlt', 'photographerPortrait', 'photographerPortraitAlt', 'socials'] as const) {
      if (updates[key] !== undefined) settingsUpdates[key] = updates[key];
    }
    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const ref = firestore.collection('settings').doc('global');
        const snap = await transaction.get(ref);
        if (!snap.exists) {
          const error: any = new Error('Settings record does not exist.');
          error.code = 'RECORD_NOT_FOUND';
          throw error;
        }
        const audit = this.buildAuditLog('Settings Updated', adminUsername, 'settings', 'global', 'Updated contact, socials, or brand settings');
        transaction.update(ref, sanitizeForFirestore(settingsUpdates));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return { ...(snap.data() as DatabaseSchema['settings']), ...settingsUpdates };
      });
    }

    const db = this.getDB();
    const ref = db.collection('settings').doc('global');
    await ref.update(sanitizeForFirestore(settingsUpdates));
    const snap = await ref.get();
    await this.addAuditLog('Settings Updated', adminUsername, 'settings', 'global', 'Updated contact, socials, or brand settings');
    return snap.data() as DatabaseSchema['settings'];
  }

  // ==================== ANALYTICS ====================
  public async recordAnalyticsEvent(event: Omit<AnalyticsEvent, 'id' | 'timestamp'>): Promise<void> {
    try {
      const db = this.getDB();
      const id = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const item: AnalyticsEvent = {
        id,
        ...event,
        timestamp: new Date().toISOString()
      };
      await db.collection('analyticsEvents').doc(id).set(sanitizeForFirestore(item));
    } catch (err) {
      console.error('[DB] Failed to record analytics event:', err);
      if (isStrictStorageMode()) throw err;
    }
  }

  public async getAnalyticsSummary(): Promise<{
    totalEvents: number;
    eventsByType: Record<string, number>;
    recentEvents: AnalyticsEvent[];
    popularCategories: Record<string, number>;
    popularImages: Record<string, number>;
  }> {
    const db = this.getDB();
    const snaps = await db.collection('analyticsEvents').get();
    const events = snaps.docs.map(d => d.data() as AnalyticsEvent);

    const eventsByType: Record<string, number> = {};
    const popularCategories: Record<string, number> = {};
    const popularImages: Record<string, number> = {};

    for (const ev of events) {
      eventsByType[ev.eventType] = (eventsByType[ev.eventType] || 0) + 1;
      if (ev.eventType === 'category_select' && ev.target) {
        popularCategories[ev.target] = (popularCategories[ev.target] || 0) + 1;
      }
      if (ev.eventType === 'portfolio_open' && ev.target) {
        popularImages[ev.target] = (popularImages[ev.target] || 0) + 1;
      }
    }

    return {
      totalEvents: events.length,
      eventsByType,
      recentEvents: events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()).slice(0, 50),
      popularCategories,
      popularImages
    };
  }

  // ==================== AUDIT LOGS ====================
  public async addAuditLog(
    action: string,
    adminUsername: string,
    recordType: AuditLog['recordType'],
    recordId: string | undefined,
    details: string
  ): Promise<void> {
    try {
      const db = this.getDB();
      const id = `log_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const log: AuditLog = {
        id,
        action,
        adminUsername,
        recordType,
        recordId: recordId || undefined,
        details,
        timestamp: new Date().toISOString()
      };
      await db.collection('auditLogs').doc(id).set(sanitizeForFirestore(log));
    } catch (err) {
      console.error('[DB] Error writing audit log:', err);
      if (isStrictStorageMode()) throw err;
    }
  }

  public async getAuditLogs(): Promise<AuditLog[]> {
    const db = this.getDB();
    const snaps = await db.collection('auditLogs').get();
    return snaps.docs
      .map(d => d.data() as AuditLog)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  // ==================== DASHBOARD STATS ====================
  public async getDashboardStats(): Promise<DashboardStats> {
    const db = this.getDB();
    const [inqSnaps, bkSnaps, cliSnaps, portSnaps] = await Promise.all([
      db.collection('inquiries').get(),
      db.collection('bookings').get(),
      db.collection('clients').get(),
      db.collection('portfolio').get()
    ]);

    const inquiries = inqSnaps.docs.map(d => d.data() as Inquiry);
    const bookings = bkSnaps.docs.map(d => d.data() as Booking);
    const clients = cliSnaps.docs.map(d => d.data() as Client);
    const portfolio = portSnaps.docs.map(d => d.data() as (PortfolioItem & { isPublished?: boolean }));

    const totalInquiries = inquiries.length;
    const pendingInquiries = inquiries.filter(i => i.status === 'New' || i.status === 'Contacted').length;
    const activeBookings = bookings.filter(b => b.bookingStatus === 'Confirmed' || b.bookingStatus === 'In Progress' || b.bookingStatus === 'Awaiting Deposit').length;
    const completedShoots = bookings.filter(b => b.bookingStatus === 'Completed').length;

    let totalRevenue = 0;
    let paidRevenue = 0;
    let outstandingRevenue = 0;

    for (const b of bookings) {
      const paid = Number.isFinite(Number(b.totalPaid)) ? Math.max(0, Number(b.totalPaid)) : 0;
      paidRevenue += paid;

      // Cancelled bookings do not create outstanding receivables. Any payment
      // retained after cancellation remains recognized as collected revenue.
      if (b.bookingStatus === 'Cancelled') {
        totalRevenue += paid;
      } else {
        const quote = Number.isFinite(Number(b.quoteAmount)) ? Math.max(0, Number(b.quoteAmount)) : 0;
        totalRevenue += quote;
        // Calculate receivables per booking. Aggregate subtraction would let
        // one customer's overpayment incorrectly offset another customer's debt.
        outstandingRevenue += Math.max(0, quote - paid);
      }
    }
    const totalClients = clients.length;
    const publishedPortfolioCount = portfolio.filter(p => p.isPublished !== false).length;

    return {
      totalInquiries,
      activeBookings,
      pendingInquiries,
      completedShoots,
      totalRevenue,
      paidRevenue,
      outstandingRevenue,
      totalClients,
      publishedPortfolioCount
    };
  }

  // ==================== CURRENCY CONVERSION HISTORY ====================
  public async addConversionRecord(
    record: Omit<CurrencyConversionRecord, 'id'>,
    adminUsername: string
  ): Promise<CurrencyConversionRecord> {
    const id = `conv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const item: CurrencyConversionRecord = { id, ...record };
    const details = `Converted ${record.originalCurrency} ${record.originalAmount} -> GHS ${record.convertedAmount} (Rate: 1 ${record.originalCurrency} = GH₵${record.exchangeRate}, Type: ${record.rateType})`;

    if (isStrictStorageMode()) {
      return this.runProductionTransaction(async (transaction, firestore) => {
        const audit = this.buildAuditLog('Currency Converted', adminUsername, 'settings', id, details);
        transaction.set(firestore.collection('conversionHistory').doc(id), sanitizeForFirestore(item));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
        return item;
      });
    }

    const db = this.getDB();
    await db.collection('conversionHistory').doc(id).set(sanitizeForFirestore(item));
    await this.addAuditLog('Currency Converted', adminUsername, 'settings', id, details);
    return item;
  }

  public async getConversionHistory(limit: number = 50): Promise<CurrencyConversionRecord[]> {
    const db = this.getDB();
    const snaps = await db.collection('conversionHistory').get();
    return snaps.docs
      .map(d => d.data() as CurrencyConversionRecord)
      .sort((a, b) => new Date(b.convertedAt).getTime() - new Date(a.convertedAt).getTime())
      .slice(0, limit);
  }

  public async clearConversionHistory(adminUsername: string): Promise<boolean> {
    if (isStrictStorageMode()) {
      // Each transaction deletes at most 499 records and writes one audit
      // entry, staying below Firestore's 500-write transaction limit. Every
      // committed deletion chunk is independently auditable.
      let deletedCount = 0;
      while (true) {
        const count = await this.runProductionTransaction(async (transaction, firestore) => {
          const query = firestore.collection('conversionHistory').limit(499);
          const snaps = await transaction.get(query);
          const audit = this.buildAuditLog(
            'Conversion History Clear Batch',
            adminUsername,
            'settings',
            undefined,
            `Deleted ${snaps.size} conversion-history records in one atomic batch`
          );
          for (const doc of snaps.docs) transaction.delete(doc.ref);
          transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
          return snaps.size;
        });
        deletedCount += count;
        if (count < 499) break;
      }
      await this.runProductionTransaction(async (transaction, firestore) => {
        const audit = this.buildAuditLog(
          'Conversion History Cleared',
          adminUsername,
          'settings',
          undefined,
          `Cleared admin currency conversion history; ${deletedCount} records deleted across audited batches`
        );
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      });
      return true;
    }

    const db = this.getDB();
    const snaps = await db.collection('conversionHistory').get();
    if (!snaps.empty) {
      const batch = db.batch();
      snaps.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
    await this.addAuditLog('Conversion History Cleared', adminUsername, 'settings', undefined, 'Cleared admin currency conversion history');
    return true;
  }

  // ==================== EXPENSES & FINANCE TRACKING ====================
  public async getExpenses(filter?: {
    category?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
    timeRange?: string;
    paymentMethod?: string;
  }): Promise<Expense[]> {
    const db = this.getDB();
    const [snaps, adjustmentSnaps] = await Promise.all([
      db.collection('expenses').get(),
      db.collection('expenseAdjustments').get()
    ]);
    const adjustments = adjustmentSnaps.docs.map((doc: any) => doc.data() as ExpenseAdjustment);
    let list = snaps.docs.map(d => {
      const expense = d.data() as Expense;
      const related = adjustments.filter(item => item.expenseId === expense.id);
      return {
        ...expense,
        adjustedAmount: Math.round((Number(expense.amount || 0) + related.reduce((sum, item) => sum + Number(item.amount || 0), 0) + Number.EPSILON) * 100) / 100,
        adjustmentCount: related.length
      };
    });

    if (filter) {
      if (filter.category && filter.category !== 'all') {
        list = list.filter(e => e.category.toLowerCase() === filter.category!.toLowerCase());
      }
      if (filter.paymentMethod && filter.paymentMethod !== 'all') {
        list = list.filter(e => e.paymentMethod.toLowerCase() === filter.paymentMethod!.toLowerCase());
      }
      if (filter.search) {
        const q = filter.search.toLowerCase().trim();
        list = list.filter(e =>
          (e.description && e.description.toLowerCase().includes(q)) ||
          (e.category && e.category.toLowerCase().includes(q)) ||
          (e.notes && e.notes.toLowerCase().includes(q)) ||
          (e.receiptRef && e.receiptRef.toLowerCase().includes(q)) ||
          (e.paymentMethod && e.paymentMethod.toLowerCase().includes(q))
        );
      }

      let filterStart = filter.startDate;
      let filterEnd = filter.endDate;
      if (filter.timeRange && !filterStart && !filterEnd) {
        const resolved = resolveDateFilter(filter.timeRange);
        filterStart = resolved.startDate;
        filterEnd = resolved.endDate;
      }

      if (filterStart || filterEnd) {
        list = list.filter(e => {
          const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
          return isDateInRange(eDate, filterStart, filterEnd);
        });
      }
    }

    return list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  public async getExpenseById(id: string): Promise<Expense | null> {
    const db = this.getDB();
    const [snap, adjustmentSnaps] = await Promise.all([
      db.collection('expenses').doc(id).get(),
      db.collection('expenseAdjustments').get()
    ]);
    if (!snap.exists) return null;
    const expense = snap.data() as Expense;
    const related = adjustmentSnaps.docs.map((doc: any) => doc.data() as ExpenseAdjustment).filter(item => item.expenseId === id);
    return {
      ...expense,
      adjustedAmount: Math.round((Number(expense.amount || 0) + related.reduce((sum, item) => sum + Number(item.amount || 0), 0) + Number.EPSILON) * 100) / 100,
      adjustmentCount: related.length
    };
  }

  public async createExpense(
    data: Omit<Expense, 'id' | 'createdAt' | 'updatedAt'>,
    adminUsername: string
  ): Promise<Expense> {

    if (isStrictStorageMode() || !this.firestore || !this.firestoreAvailable) {
      const id = 'exp_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
      const amt = roundNonNegativeMoney(data.amount, 'Expense amount');
      if (amt <= 0) {
        const error: any = new Error('Expense amount must be greater than zero.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }
      if (!data.description || !data.description.trim()) {
        const error: any = new Error('Expense description is required.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }
      const now = new Date().toISOString();
      const expenseDate = data.date || now.split('T')[0];
      if (!isValidDateOnly(expenseDate)) {
        const error: any = new Error('Expense date must be a valid YYYY-MM-DD date.');
        error.code = 'INVALID_FINANCIAL_VALUE';
        throw error;
      }
      const expense: Expense = {
        id,
        category: data.category || 'Other',
        amount: amt,
        date: expenseDate,
        description: data.description.trim(),
        paymentMethod: data.paymentMethod || 'Mobile Money',
        receiptRef: data.receiptRef ? data.receiptRef.trim() : undefined,
        notes: data.notes ? data.notes.trim() : undefined,
        createdAt: now,
        updatedAt: now
      };
      await this.runProductionTransaction(async (transaction, firestore) => {
        const audit = this.buildAuditLog(
          'Expense Created', adminUsername, 'expense', id,
          'Recorded expense of GH₵' + amt.toFixed(2) + ' (' + expense.category + ': ' + expense.description + ')'
        );
        transaction.set(firestore.collection('expenses').doc(id), sanitizeForFirestore(expense));
        transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      });
      return expense;
    }
    const db = this.getDB();
    const id = `exp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const amt = Math.max(0, Math.round(Number(data.amount || 0) * 100) / 100);

    const expense: Expense = {
      id,
      category: data.category || 'Other',
      amount: amt,
      date: data.date || new Date().toISOString().split('T')[0],
      description: (data.description || '').trim(),
      paymentMethod: data.paymentMethod || 'Mobile Money',
      receiptRef: data.receiptRef ? data.receiptRef.trim() : undefined,
      notes: data.notes ? data.notes.trim() : undefined,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await db.collection('expenses').doc(id).set(sanitizeForFirestore(expense));
    await this.addAuditLog(
      'Expense Created',
      adminUsername,
      'expense',
      id,
      `Recorded expense of GH₵${amt.toFixed(2)} (${expense.category}: ${expense.description})`
    );

    return expense;
  }

  public async createExpenseAdjustment(
    expenseId: string,
    input: { amount: number; date: string; reason: string; paymentMethod: string; reference?: string; notes?: string; idempotencyKey: string },
    adminUsername: string
  ): Promise<ExpenseAdjustment> {
    const amount = Math.round(Number(input.amount) * 100) / 100;
    const reason = String(input.reason || '').trim();
    const key = String(input.idempotencyKey || '').trim();
    const method = String(input.paymentMethod || '');
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1_000_000_000_000 ||
      !Number.isSafeInteger(Math.round(Number(input.amount) * 100)) || !isValidDateOnly(input.date) ||
      !reason || reason.length > 500 ||
      !['Mobile Money', 'Bank Transfer', 'Cash', 'Credit/Debit Card', 'Other'].includes(method) ||
      key.length < 8 || key.length > 128 ||
      String(input.reference || '').length > 120 || String(input.notes || '').length > 500) {
      const error: any = new Error('A non-zero adjustment, valid date, reason, payment method and idempotency key are required.');
      error.code = 'INVALID_FINANCIAL_VALUE';
      throw error;
    }
    const normalized = { expenseId, amount, date: input.date, reason, paymentMethod: method,
      reference: String(input.reference || '').trim(), notes: String(input.notes || '').trim() };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const id = 'exa_' + crypto.createHash('sha256').update(expenseId + ':' + key).digest('hex').slice(0, 40);
    const now = new Date().toISOString();
    return this.runProductionTransaction(async (transaction, firestore) => {
      const adjustmentRef = firestore.collection('expenseAdjustments').doc(id);
      const existing = await transaction.get(adjustmentRef);
      if (existing.exists) {
        const prior = existing.data() as ExpenseAdjustment;
        if (prior.requestFingerprint !== fingerprint) {
          const conflict: any = new Error('This idempotency key was already used for different expense adjustment details.');
          conflict.code = 'IDEMPOTENCY_CONFLICT';
          throw conflict;
        }
        return prior;
      }
      const expenseRef = firestore.collection('expenses').doc(expenseId);
      const expenseSnap = await transaction.get(expenseRef);
      if (!expenseSnap.exists) {
        const missing: any = new Error('Expense not found.');
        missing.code = 'RECORD_NOT_FOUND';
        throw missing;
      }
      const balanceRef = firestore.collection('expenseBalances').doc(expenseId);
      const balanceSnap = await transaction.get(balanceRef);
      let current: number;
      if (balanceSnap.exists) current = Number(balanceSnap.data()?.currentAmount ?? expenseSnap.data()?.amount ?? 0);
      else {
        const priorSnap = await transaction.get(firestore.collection('expenseAdjustments').where('expenseId', '==', expenseId));
        current = Number(expenseSnap.data()?.amount || 0) + priorSnap.docs.reduce((sum: number, doc: any) => sum + Number(doc.data().amount || 0), 0);
      }
      const corrected = Math.round((current + amount + Number.EPSILON) * 100) / 100;
      if (!Number.isFinite(corrected) || corrected < 0 || corrected > 1_000_000_000_000 || !Number.isSafeInteger(Math.round(corrected * 100))) {
        const invalid: any = new Error('Expense adjustments cannot reduce the expense below GH₵0.00.');
        invalid.code = 'INVALID_FINANCIAL_VALUE';
        throw invalid;
      }
      const adjustment: ExpenseAdjustment = { id, expenseId, amount, date: input.date, reason,
        paymentMethod: method as any, reference: normalized.reference || undefined,
        notes: normalized.notes || undefined, recordedAt: now, actor: adminUsername,
        idempotencyKey: key, requestFingerprint: fingerprint };
      const audit = this.buildAuditLog('Expense Adjusted', adminUsername, 'expense', expenseId,
        'Recorded expense adjustment of GH₵' + amount.toFixed(2) + ': ' + reason);
      transaction.set(adjustmentRef, sanitizeForFirestore(adjustment));
      transaction.set(balanceRef, sanitizeForFirestore({ expenseId, currentAmount: corrected, updatedAt: now }));
      transaction.set(firestore.collection('auditLogs').doc(audit.id), sanitizeForFirestore(audit));
      return adjustment;
    });
  }

  public async getExpenseAdjustments(): Promise<ExpenseAdjustment[]> {
    const snaps = await this.getDB().collection('expenseAdjustments').get();
    return snaps.docs.map((doc: any) => doc.data() as ExpenseAdjustment)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }

  public async updateExpense(_id: string, _updates: Partial<Expense>, _adminUsername: string): Promise<Expense | null> {
    const error: any = new Error('Expense records are immutable. Record a separate correcting entry instead of editing history.');
    error.code = 'FINANCIAL_RECORD_LOCKED';
    throw error;
  }

  public async deleteExpense(_id: string, _adminUsername: string): Promise<boolean> {
    const error: any = new Error('Expense records cannot be deleted. Preserve the original record and use a correcting entry.');
    error.code = 'FINANCIAL_RECORD_LOCKED';
    throw error;
  }

  // ==================== FINANCIAL CALCULATIONS & ANALYTICS ====================
  public async getFinanceOverview(timeRange: string = 'all', customStart?: string, customEnd?: string): Promise<FinanceOverviewStats> {
    const db = this.getDB();
    // Use immutable ledger events as the source of truth where a booking has
    // entered the ledger. Legacy bookings without events retain their historical
    // projection-based rows until their first ledger mutation.
    const [bkSnaps, expSnaps, adjustmentSnaps, financialEventSnaps] = await Promise.all([
      db.collection('bookings').get(),
      db.collection('expenses').get(),
      db.collection('expenseAdjustments').get(),
      db.collection('financialEvents').get()
    ]);
    const allBookings = bkSnaps.docs.map(d => d.data() as Booking);
    const baseExpenses = expSnaps.docs.map(d => d.data() as Expense);
    const expensesById = new Map<string, Expense>(baseExpenses.map(expense => [expense.id, expense]));
    const allAdjustments = adjustmentSnaps.docs.map(d => d.data() as ExpenseAdjustment);
    const allFinancialEvents = financialEventSnaps.docs.map(d => d.data() as FinancialEvent);
    const financialEventsByBooking = new Map<string, FinancialEvent[]>();
    for (const event of allFinancialEvents) {
      if (!event.bookingId) continue;
      const rows = financialEventsByBooking.get(event.bookingId) || [];
      rows.push(event);
      financialEventsByBooking.set(event.bookingId, rows);
    }
    // Apply signed corrections on the date they were recorded, without mutating
    // the immutable source expense. Shared by every chart and aggregate below.
    const allExpenses = [
      ...baseExpenses,
      ...allAdjustments.map(adjustment => {
        const original = expensesById.get(adjustment.expenseId);
        return {
          id: 'adjustment_' + adjustment.id,
          date: adjustment.date,
          category: original?.category || 'Other',
          amount: Number(adjustment.amount || 0),
          description: 'Expense adjustment: ' + adjustment.reason,
          paymentMethod: adjustment.paymentMethod,
          createdAt: adjustment.recordedAt,
          updatedAt: adjustment.recordedAt
        } as Expense;
      })
    ];

    const { startDate, endDate } = resolveDateFilter(timeRange, customStart, customEnd);
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const currentMonthKey = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}`;
    const currentYearKey = `${currentYear}`;

    let totalRevenue = 0;
    let revenueThisMonth = 0;
    let revenueThisYear = 0;
    let depositRevenue = 0;
    let finalPaymentRevenue = 0;
    let additionalPaymentRevenue = 0;
    let refundedTotal = 0;
    let outstandingPayments = 0;
    let paidBookingsCount = 0;
    let totalBookingsCount = 0;

    for (const b of allBookings) {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const quote = Number(b.quoteAmount || 0);
      const paid = Number(b.totalPaid || 0);
      const deposit = Number(b.depositAmount || 0);
      const finalP = Number(b.finalPayment || 0);
      const additional = Number(b.additionalPayment || 0);
      const refund = Number(b.refundAmount || 0);
      const bookingDateStr = b.date || (b.createdAt ? b.createdAt.split('T')[0] : '');
      const bookingEvents = financialEventsByBooking.get(b.id) || [];

      if (bookingEvents.length > 0) {
        // Ledger-backed revenue follows the actual payment/refund date. Legacy
        // opening balances have no provable date: include them only in unbounded
        // all-time totals, never in a guessed month or year.
        totalRevenue += getBookingCashMovement(b, bookingEvents, startDate, endDate);
        revenueThisMonth += getBookingCashMovement(
          b, bookingEvents, currentMonthKey + '-01', currentMonthKey + '-31'
        );
        revenueThisYear += getBookingCashMovement(
          b, bookingEvents, currentYearKey + '-01-01', currentYearKey + '-12-31'
        );

        for (const event of bookingEvents) {
          const dateUnknown = Boolean(event.legacyDateUnknown) || !event.eventDate;
          const inRange = dateUnknown
            ? !startDate && !endDate
            : isDateInRange(event.eventDate!, startDate, endDate);
          if (!inRange) continue;
          if (event.eventType === 'refund') {
            refundedTotal += Number(event.amount || 0);
          } else if (event.eventType === 'payment' || event.eventType === 'opening_balance') {
            const amount = Number(event.amount || 0);
            if (event.component === 'deposit') depositRevenue += amount;
            else if (event.component === 'final_payment') finalPaymentRevenue += amount;
            else if (event.component === 'additional_payment') additionalPaymentRevenue += amount;
          }
        }

        // Booking counts and outstanding balances remain tied to booking date,
        // not the later date on which cash happened to move.
        if (isDateInRange(bookingDateStr, startDate, endDate) && !isCancelled) {
          totalBookingsCount += 1;
          if (paid > 0) paidBookingsCount += 1;
          outstandingPayments += Math.max(0, quote - paid);
        }
        continue;
      }

      // Legacy bookings without ledger events retain booking-date projections.
      if (!isCancelled || paid > 0) {
        if (bookingDateStr.startsWith(currentMonthKey)) revenueThisMonth += paid;
        if (bookingDateStr.startsWith(currentYearKey)) revenueThisYear += paid;
      }

      if (!isDateInRange(bookingDateStr, startDate, endDate)) continue;
      if (isCancelled) {
        if (paid > 0) {
          totalRevenue += paid;
          depositRevenue += deposit;
          finalPaymentRevenue += finalP;
          additionalPaymentRevenue += additional;
          refundedTotal += refund;
        } else if (refund > 0) {
          depositRevenue += deposit;
          finalPaymentRevenue += finalP;
          additionalPaymentRevenue += additional;
          refundedTotal += refund;
        }
        continue;
      }

      totalBookingsCount += 1;
      if (paid > 0) {
        paidBookingsCount += 1;
        totalRevenue += paid;
      }
      depositRevenue += deposit;
      finalPaymentRevenue += finalP;
      additionalPaymentRevenue += additional;
      refundedTotal += refund;
      outstandingPayments += Math.max(0, quote - paid);
    }

    let totalExpenses = 0;
    let expensesThisMonth = 0;
    let expensesThisYear = 0;

    for (const e of allExpenses) {
      const amt = Number(e.amount || 0);
      const expenseDateStr = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');

      // Secondary calendar comparisons
      if (expenseDateStr.startsWith(currentMonthKey)) {
        expensesThisMonth += amt;
      }
      if (expenseDateStr.startsWith(currentYearKey)) {
        expensesThisYear += amt;
      }

      // Check if within selected date filter
      if (!isDateInRange(expenseDateStr, startDate, endDate)) continue;

      totalExpenses += amt;
    }

    const netIncome = Math.round((totalRevenue - totalExpenses) * 100) / 100;
    const netIncomeThisMonth = Math.round((revenueThisMonth - expensesThisMonth) * 100) / 100;
    const netIncomeThisYear = Math.round((revenueThisYear - expensesThisYear) * 100) / 100;
    const averageBookingValue = paidBookingsCount > 0
      ? Math.round((totalRevenue / paidBookingsCount) * 100) / 100
      : (totalBookingsCount > 0 ? Math.round((totalRevenue / totalBookingsCount) * 100) / 100 : 0);

    return {
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      revenueThisMonth: Math.round(revenueThisMonth * 100) / 100,
      revenueThisYear: Math.round(revenueThisYear * 100) / 100,
      totalExpenses: Math.round(totalExpenses * 100) / 100,
      expensesThisMonth: Math.round(expensesThisMonth * 100) / 100,
      expensesThisYear: Math.round(expensesThisYear * 100) / 100,
      netIncome,
      netIncomeThisMonth,
      netIncomeThisYear,
      outstandingPayments: Math.round(outstandingPayments * 100) / 100,
      paidBookingsCount,
      totalBookingsCount,
      averageBookingValue,
      depositRevenue: Math.round(depositRevenue * 100) / 100,
      finalPaymentRevenue: Math.round(finalPaymentRevenue * 100) / 100,
      additionalPaymentRevenue: Math.round(additionalPaymentRevenue * 100) / 100,
      refundedTotal: Math.round(refundedTotal * 100) / 100
    };
  }

  public async getFinanceAnalytics(timeRange: string = 'this_year', customStart?: string, customEnd?: string): Promise<FinanceAnalyticsData> {
    const db = this.getDB();
    const [bkSnaps, expSnaps, adjustmentSnaps, financialEventSnaps] = await Promise.all([
      db.collection('bookings').get(),
      db.collection('expenses').get(),
      db.collection('expenseAdjustments').get(),
      db.collection('financialEvents').get()
    ]);

    const allBookings = bkSnaps.docs.map(d => d.data() as Booking);
    const allFinancialEvents = financialEventSnaps.docs.map(d => d.data() as FinancialEvent);
    const financialEventsByBooking = new Map<string, FinancialEvent[]>();
    for (const event of allFinancialEvents) {
      if (!event.bookingId) continue;
      const rows = financialEventsByBooking.get(event.bookingId) || [];
      rows.push(event);
      financialEventsByBooking.set(event.bookingId, rows);
    }
    const baseExpenses = expSnaps.docs.map(d => d.data() as Expense);
    const expensesById = new Map<string, Expense>(baseExpenses.map(expense => [expense.id, expense]));
    const allAdjustments = adjustmentSnaps.docs.map(d => d.data() as ExpenseAdjustment);
    // Apply signed corrections on the date they were recorded, without mutating
    // the immutable source expense. Shared by every chart and aggregate below.
    const allExpenses = [
      ...baseExpenses,
      ...allAdjustments.map(adjustment => {
        const original = expensesById.get(adjustment.expenseId);
        return {
          id: 'adjustment_' + adjustment.id,
          date: adjustment.date,
          category: original?.category || 'Other',
          amount: Number(adjustment.amount || 0),
          description: 'Expense adjustment: ' + adjustment.reason,
          paymentMethod: adjustment.paymentMethod,
          createdAt: adjustment.recordedAt,
          updatedAt: adjustment.recordedAt
        } as Expense;
      })
    ];

    const { startDate, endDate } = resolveDateFilter(timeRange, customStart, customEnd);

    // 1. Monthly Revenue & Expenses (Rolling Last 6 Months)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const now = new Date();
    const monthlyRevenue: FinanceAnalyticsData['monthlyRevenue'] = [];

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const y = d.getFullYear();
      const m = d.getMonth();
      const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
      const monthLabel = `${monthNames[m]} ${y}`;

      const mRevenue = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, monthKey + '-01', monthKey + '-31');
        }, 0);

      const mExpenses = allExpenses
        .filter(e => {
          const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
          return eDate.startsWith(monthKey);
        })
        .reduce((sum, e) => sum + Number(e.amount || 0), 0);

      monthlyRevenue.push({
        month: monthKey,
        monthLabel,
        revenue: Math.round(mRevenue * 100) / 100,
        expenses: Math.round(mExpenses * 100) / 100,
        netIncome: Math.round((mRevenue - mExpenses) * 100) / 100
      });
    }

    // 2. Revenue Over Time
    const revenueOverTime: FinanceAnalyticsData['revenueOverTime'] = [];

    if (timeRange === 'this_year') {
      const year = now.getFullYear();
      for (let m = 0; m < 12; m++) {
        const monthKey = `${year}-${String(m + 1).padStart(2, '0')}`;
        const label = `${monthNames[m]} ${year}`;

        const mRevenue = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, monthKey + '-01', monthKey + '-31');
        }, 0);

        const mExpenses = allExpenses
          .filter(e => {
            const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
            return eDate.startsWith(monthKey);
          })
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);

        revenueOverTime.push({
          date: label,
          revenue: Math.round(mRevenue * 100) / 100,
          expenses: Math.round(mExpenses * 100) / 100,
          netIncome: Math.round((mRevenue - mExpenses) * 100) / 100
        });
      }
    } else if (timeRange === 'this_month') {
      const year = now.getFullYear();
      const month = now.getMonth();
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      for (let day = 1; day <= daysInMonth; day++) {
        const dayKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const label = `${monthNames[month]} ${String(day).padStart(2, '0')}`;

        const dayRev = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, dayKey, dayKey);
        }, 0);

        const dayExp = allExpenses
          .filter(e => {
            const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
            return eDate === dayKey;
          })
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);

        revenueOverTime.push({
          date: label,
          revenue: Math.round(dayRev * 100) / 100,
          expenses: Math.round(dayExp * 100) / 100,
          netIncome: Math.round((dayRev - dayExp) * 100) / 100
        });
      }
    } else if (timeRange === 'this_week') {
      const day = now.getDay();
      const diffToMonday = (day + 6) % 7;
      const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday);
      for (let i = 0; i < 7; i++) {
        const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        const y = d.getFullYear();
        const m = d.getMonth();
        const dayNum = d.getDate();
        const dayKey = `${y}-${String(m + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const label = `${weekdayNames[d.getDay()]} ${monthNames[m]} ${String(dayNum).padStart(2, '0')}`;

        const dayRev = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, dayKey, dayKey);
        }, 0);

        const dayExp = allExpenses
          .filter(e => {
            const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
            return eDate === dayKey;
          })
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);

        revenueOverTime.push({
          date: label,
          revenue: Math.round(dayRev * 100) / 100,
          expenses: Math.round(dayExp * 100) / 100,
          netIncome: Math.round((dayRev - dayExp) * 100) / 100
        });
      }
    } else if (timeRange === 'today') {
      const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const label = `Today (${monthNames[now.getMonth()]} ${now.getDate()})`;

      const dayRev = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, dayKey, dayKey);
        }, 0);

      const dayExp = allExpenses
        .filter(e => {
          const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
          return eDate === dayKey;
        })
        .reduce((sum, e) => sum + Number(e.amount || 0), 0);

      revenueOverTime.push({
        date: label,
        revenue: Math.round(dayRev * 100) / 100,
        expenses: Math.round(dayExp * 100) / 100,
        netIncome: Math.round((dayRev - dayExp) * 100) / 100
      });
    } else if (timeRange === 'last_3_months') {
      for (let i = 2; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const y = d.getFullYear();
        const m = d.getMonth();
        const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
        const label = `${monthNames[m]} ${y}`;

        const mRevenue = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, monthKey + '-01', monthKey + '-31');
        }, 0);

        const mExpenses = allExpenses
          .filter(e => {
            const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
            return eDate.startsWith(monthKey);
          })
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);

        revenueOverTime.push({
          date: label,
          revenue: Math.round(mRevenue * 100) / 100,
          expenses: Math.round(mExpenses * 100) / 100,
          netIncome: Math.round((mRevenue - mExpenses) * 100) / 100
        });
      }
    } else {
      for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const y = d.getFullYear();
        const m = d.getMonth();
        const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
        const label = `${monthNames[m]} ${y}`;

        const mRevenue = allBookings.reduce((sum, booking) => {
          const events = financialEventsByBooking.get(booking.id) || [];
          return sum + getBookingCashMovement(booking, events, monthKey + '-01', monthKey + '-31');
        }, 0);

        const mExpenses = allExpenses
          .filter(e => {
            const eDate = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
            return eDate.startsWith(monthKey);
          })
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);

        revenueOverTime.push({
          date: label,
          revenue: Math.round(mRevenue * 100) / 100,
          expenses: Math.round(mExpenses * 100) / 100,
          netIncome: Math.round((mRevenue - mExpenses) * 100) / 100
        });
      }
    }

    // 3. Revenue by Service
    const serviceMap: Record<string, { revenue: number; count: number }> = {};
    let totalServiceRevenue = 0;

    for (const b of allBookings) {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const bookingDateStr = b.date || (b.createdAt ? b.createdAt.split('T')[0] : '');
      const events = financialEventsByBooking.get(b.id) || [];
      const hasEventInRange = events.some(event => {
        const dateUnknown = Boolean(event.legacyDateUnknown) || !event.eventDate;
        return dateUnknown ? !startDate && !endDate : isDateInRange(event.eventDate!, startDate, endDate);
      });
      const bookingDateInRange = isDateInRange(bookingDateStr, startDate, endDate);
      // Service counts follow the booking date; cash revenue follows the ledger event date.
      // Keep a booking when either dimension falls in range so a payment outside the
      // reporting window cannot hide a shoot scheduled inside it.
      if (!bookingDateInRange && !hasEventInRange) continue;

      const bookingRevenue = getBookingCashMovement(b, events, startDate, endDate);
      if (isCancelled && bookingRevenue === 0 && events.length === 0) continue;
      const srv = b.serviceTitle || 'Editorial Shoot';
      if (!serviceMap[srv]) serviceMap[srv] = { revenue: 0, count: 0 };
      serviceMap[srv].revenue += bookingRevenue;
      if (!isCancelled && isDateInRange(bookingDateStr, startDate, endDate)) serviceMap[srv].count += 1;
      totalServiceRevenue += bookingRevenue;
    }

    const revenueByService: FinanceAnalyticsData['revenueByService'] = Object.entries(serviceMap)
      .map(([service, data]) => ({
        service,
        revenue: Math.round(data.revenue * 100) / 100,
        count: data.count,
        percentage: totalServiceRevenue > 0 ? Math.round((data.revenue / totalServiceRevenue) * 100) : 0
      }))
      .sort((a, b) => b.revenue - a.revenue);

    // 4. Expenses by Category
    const categoryMap: Record<string, { amount: number; count: number }> = {};
    let totalCatExpense = 0;

    for (const e of allExpenses) {
      const expenseDateStr = e.date || (e.createdAt ? e.createdAt.split('T')[0] : '');
      if (!isDateInRange(expenseDateStr, startDate, endDate)) continue;

      const cat = e.category || 'Other';
      const amt = Number(e.amount || 0);
      if (!categoryMap[cat]) {
        categoryMap[cat] = { amount: 0, count: 0 };
      }
      categoryMap[cat].amount += amt;
      categoryMap[cat].count += 1;
      totalCatExpense += amt;
    }

    const expensesByCategory: FinanceAnalyticsData['expensesByCategory'] = Object.entries(categoryMap)
      .map(([category, data]) => ({
        category,
        amount: Math.round(data.amount * 100) / 100,
        count: data.count,
        percentage: totalCatExpense > 0 ? Math.round((data.amount / totalCatExpense) * 100) : 0
      }))
      .sort((a, b) => b.amount - a.amount);

    // 5. Paid vs Outstanding
    let paidTotal = 0;
    let paidCount = 0;
    let outstandingTotal = 0;
    let outstandingCount = 0;

    for (const b of allBookings) {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const quote = Number(b.quoteAmount || 0);
      const paid = Number(b.totalPaid || 0);
      const bookingDateStr = b.date || (b.createdAt ? b.createdAt.split('T')[0] : '');
      const events = financialEventsByBooking.get(b.id) || [];
      if (events.length > 0) {
        paidTotal += getBookingCashMovement(b, events, startDate, endDate);
        if (!isCancelled && isDateInRange(bookingDateStr, startDate, endDate)) {
          if (paid >= quote && quote > 0) paidCount++;
          const out = Math.max(0, quote - paid);
          if (out > 0) {
            outstandingTotal += out;
            outstandingCount++;
          }
        }
        continue;
      }
      if (isCancelled && paid === 0) continue;
      if (!isDateInRange(bookingDateStr, startDate, endDate)) continue;
      paidTotal += paid;
      if (!isCancelled) {
        if (paid >= quote && quote > 0) paidCount++;
        const out = Math.max(0, quote - paid);
        if (out > 0) {
          outstandingTotal += out;
          outstandingCount++;
        }
      }
    }

    const paidVsOutstanding: FinanceAnalyticsData['paidVsOutstanding'] = [
      { name: 'Paid Collections', value: Math.round(paidTotal * 100) / 100, count: paidCount, color: '#10B981' },
      { name: 'Outstanding Balances', value: Math.round(outstandingTotal * 100) / 100, count: outstandingCount, color: '#F59E0B' }
    ];

    // 6. Income Components
    let totalDeposits = 0;
    let totalFinal = 0;
    let totalAdditional = 0;
    let refundedTotal = 0;

    for (const b of allBookings) {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const paid = Number(b.totalPaid || 0);
      const refund = Number(b.refundAmount || 0);
      const bookingDateStr = b.date || (b.createdAt ? b.createdAt.split('T')[0] : '');
      const events = financialEventsByBooking.get(b.id) || [];
      if (events.length > 0) {
        for (const event of events) {
          const dateUnknown = Boolean(event.legacyDateUnknown) || !event.eventDate;
          const inRange = dateUnknown
            ? !startDate && !endDate
            : isDateInRange(event.eventDate!, startDate, endDate);
          if (!inRange) continue;
          if (event.eventType === 'refund') refundedTotal += Number(event.amount || 0);
          else if (event.eventType === 'payment' || event.eventType === 'opening_balance') {
            const amount = Number(event.amount || 0);
            if (event.component === 'deposit') totalDeposits += amount;
            else if (event.component === 'final_payment') totalFinal += amount;
            else if (event.component === 'additional_payment') totalAdditional += amount;
          }
        }
        continue;
      }
      if (isCancelled && paid === 0 && refund === 0) continue;
      if (!isDateInRange(bookingDateStr, startDate, endDate)) continue;
      totalDeposits += Number(b.depositAmount || 0);
      totalFinal += Number(b.finalPayment || 0);
      totalAdditional += Number(b.additionalPayment || 0);
      refundedTotal += refund;
    }
    const totalCollected = totalDeposits + totalFinal + totalAdditional;

    const incomeComponents: FinanceAnalyticsData['incomeComponents'] = [
      {
        name: 'Deposit Payments',
        value: Math.round(totalDeposits * 100) / 100,
        percentage: totalCollected > 0 ? Math.round((totalDeposits / totalCollected) * 100) : 0,
        color: '#D4AF37'
      },
      {
        name: 'Final Balance Payments',
        value: Math.round(totalFinal * 100) / 100,
        percentage: totalCollected > 0 ? Math.round((totalFinal / totalCollected) * 100) : 0,
        color: '#10B981'
      },
      {
        name: 'Additional Shoot Payments',
        value: Math.round(totalAdditional * 100) / 100,
        percentage: totalCollected > 0 ? Math.round((totalAdditional / totalCollected) * 100) : 0,
        color: '#6366F1'
      }
    ];

    return {
      revenueOverTime,
      monthlyRevenue,
      revenueByService,
      expensesByCategory,
      paidVsOutstanding,
      incomeComponents,
      refundedTotal: Math.round(refundedTotal * 100) / 100
    };
  }

  public async getFinancialTransactions(filter?: {
    search?: string;
    type?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    timeRange?: string;
    limit?: number;
  }): Promise<FinancialTransaction[]> {
    const db = this.getDB();
    const [bkSnaps, expSnaps, adjustmentSnaps, financialEventSnaps] = await Promise.all([
      db.collection('bookings').get(),
      db.collection('expenses').get(),
      db.collection('expenseAdjustments').get(),
      db.collection('financialEvents').get()
    ]);

    const allBookings = bkSnaps.docs.map(d => d.data() as Booking);
    const allExpenses = expSnaps.docs.map(d => d.data() as Expense);
    const allAdjustments = adjustmentSnaps.docs.map(d => d.data() as ExpenseAdjustment);
    const allFinancialEvents = financialEventSnaps.docs.map(d => d.data() as FinancialEvent);
    const financialEventsByBooking = new Map<string, FinancialEvent[]>();
    for (const event of allFinancialEvents) {
      if (!event.bookingId) continue;
      const rows = financialEventsByBooking.get(event.bookingId) || [];
      rows.push(event);
      financialEventsByBooking.set(event.bookingId, rows);
    }
    const expensesById = new Map<string, Expense>(allExpenses.map(expense => [expense.id, expense]));

    const transactions: FinancialTransaction[] = [];

    // Transform Bookings into Transaction Records
    for (const b of allBookings) {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const quote = Number(b.quoteAmount || 0);
      const paid = Number(b.totalPaid || 0);
      const date = b.date || (b.createdAt ? b.createdAt.split('T')[0] : new Date().toISOString().split('T')[0]);
      const bookingEvents = financialEventsByBooking.get(b.id) || [];
      const hasLedgerHistory = bookingEvents.length > 0;

      if (hasLedgerHistory) {
        const netCollected = bookingEvents.reduce((sum, event) => {
          if (event.eventType === 'payment' || event.eventType === 'opening_balance') return sum + Number(event.amount || 0);
          if (event.eventType === 'refund') return sum - Number(event.amount || 0);
          return sum;
        }, 0);
        for (const event of bookingEvents) {
          if (!['payment', 'refund', 'opening_balance'].includes(event.eventType)) continue;
          const legacyDateUnknown = Boolean(event.legacyDateUnknown) || !event.eventDate;
          const eventDate = event.eventDate || date;
          const isRefund = event.eventType === 'refund';
          const component = event.component || 'deposit';
          const componentLabel = component === 'deposit' ? 'Deposit' :
            component === 'additional_payment' ? 'Additional Payment' : 'Final Payment';
          const retained = isCancelled && !isRefund && netCollected > 0;
          const status: FinancialTransaction['status'] = isRefund
            ? 'Refunded'
            : isCancelled ? (retained ? 'Cancelled — Payment Retained' : 'Refunded')
            : (paid >= quote && quote > 0 ? 'Paid' : 'Partially Paid');
          transactions.push({
            id: event.id,
            date: eventDate,
            type: isRefund ? 'refund' : component,
            typeLabel: isRefund ? 'Client Refund' :
              event.eventType === 'opening_balance' ? 'Legacy ' + componentLabel + ' (date unavailable)' : componentLabel + ' Payment',
            title: (isRefund ? 'Refund - ' : event.eventType === 'opening_balance' ? 'Legacy ' : '') + componentLabel + ' - ' + b.serviceTitle,
            clientOrPayee: event.clientName || b.clientName,
            serviceOrCategory: event.serviceTitle || b.serviceTitle,
            amount: isRefund ? -Number(event.amount || 0) : Number(event.amount || 0),
            status,
            paymentMethod: event.paymentMethod || 'Unspecified (legacy)',
            notes: [
              'Booking ref: ' + b.bookingReference,
              event.reference ? 'Ref: ' + event.reference : '',
              event.notes || '',
              legacyDateUnknown ? 'Original transaction date unavailable; booking date shown.' : ''
            ].filter(Boolean).join(' - '),
            bookingId: b.id,
            bookingRef: b.bookingReference,
            legacyDateUnknown: legacyDateUnknown || undefined
          });
        }
        if (quote > 0 && paid === 0 && !isCancelled) {
          transactions.push({
            id: `tx_pen_${b.id}`,
            date,
            type: 'booking_full',
            typeLabel: 'Pending Invoice',
            title: `Pending Quote - ${b.serviceTitle}`,
            clientOrPayee: b.clientName,
            serviceOrCategory: b.serviceTitle,
            amount: quote,
            status: 'Pending',
            paymentMethod: 'Unpaid',
            notes: `Booking ref: ${b.bookingReference}`,
            bookingId: b.id,
            bookingRef: b.bookingReference
          });
        }
      } else {
      const isCancelled = b.bookingStatus === 'Cancelled';
      const quote = Number(b.quoteAmount || 0);
      const paid = Number(b.totalPaid || 0);
      const deposit = Number(b.depositAmount || 0);
      const finalP = Number(b.finalPayment || 0);
      const additional = Number(b.additionalPayment || 0);
      const refund = Number(b.refundAmount || 0);
      const date = b.date || (b.createdAt ? b.createdAt.split('T')[0] : new Date().toISOString().split('T')[0]);

      const isRetained = isCancelled && paid > 0;

      if (deposit > 0) {
        let status: FinancialTransaction['status'] = 'Deposit Paid';
        if (isRetained) {
          status = 'Cancelled — Deposit Retained';
        } else if (isCancelled) {
          status = refund >= deposit ? 'Refunded' : 'Cancelled';
        } else if (paid >= quote) {
          status = 'Paid';
        }

        transactions.push({
          id: `tx_dep_${b.id}`,
          date,
          type: 'deposit',
          typeLabel: isRetained ? 'Retained Deposit' : isCancelled ? 'Cancelled Deposit' : 'Deposit Payment',
          title: isRetained
            ? `Retained Deposit - ${b.serviceTitle}`
            : isCancelled
            ? `Cancelled Deposit - ${b.serviceTitle}`
            : `Deposit - ${b.serviceTitle}`,
          clientOrPayee: b.clientName,
          serviceOrCategory: b.serviceTitle,
          amount: deposit,
          status,
          paymentMethod: 'Mobile Money / Transfer',
          notes: b.notes ? `Booking ref: ${b.bookingReference}. ${b.notes}` : `Booking ref: ${b.bookingReference}`,
          bookingId: b.id,
          bookingRef: b.bookingReference
        });
      }

      if (additional > 0) {
        let status: FinancialTransaction['status'] = 'Partially Paid';
        if (isRetained) {
          status = 'Cancelled — Payment Retained';
        } else if (isCancelled) {
          status = 'Cancelled';
        }

        transactions.push({
          id: `tx_add_${b.id}`,
          date,
          type: 'additional_payment',
          typeLabel: isRetained ? 'Retained Add-on' : 'Additional Payment',
          title: `Add-on - ${b.serviceTitle}`,
          clientOrPayee: b.clientName,
          serviceOrCategory: b.serviceTitle,
          amount: additional,
          status,
          paymentMethod: 'Bank Transfer / MoMo',
          notes: `Booking ref: ${b.bookingReference}`,
          bookingId: b.id,
          bookingRef: b.bookingReference
        });
      }

      if (finalP > 0) {
        let status: FinancialTransaction['status'] = 'Paid';
        if (isRetained) {
          status = 'Cancelled — Payment Retained';
        } else if (isCancelled) {
          status = 'Cancelled';
        }

        transactions.push({
          id: `tx_fin_${b.id}`,
          date,
          type: 'final_payment',
          typeLabel: isRetained ? 'Retained Final Payment' : 'Final Balance Payment',
          title: `Final Payment - ${b.serviceTitle}`,
          clientOrPayee: b.clientName,
          serviceOrCategory: b.serviceTitle,
          amount: finalP,
          status,
          paymentMethod: 'Direct Payment',
          notes: `Booking ref: ${b.bookingReference}`,
          bookingId: b.id,
          bookingRef: b.bookingReference
        });
      }

      if (quote > 0 && paid === 0 && !isCancelled) {
        transactions.push({
          id: `tx_pen_${b.id}`,
          date,
          type: 'booking_full',
          typeLabel: 'Pending Invoice',
          title: `Pending Quote - ${b.serviceTitle}`,
          clientOrPayee: b.clientName,
          serviceOrCategory: b.serviceTitle,
          amount: quote,
          status: 'Pending',
          paymentMethod: 'Unpaid',
          notes: `Booking ref: ${b.bookingReference}`,
          bookingId: b.id,
          bookingRef: b.bookingReference
        });
      }

      if (refund > 0) {
        transactions.push({
          id: `tx_ref_${b.id}`,
          date,
          type: 'refund',
          typeLabel: 'Client Refund',
          title: `Refund - ${b.serviceTitle}`,
          clientOrPayee: b.clientName,
          serviceOrCategory: b.serviceTitle,
          amount: -refund,
          status: 'Refunded',
          paymentMethod: 'Reversed Payment',
          notes: `Refunded for booking ${b.bookingReference}${isCancelled ? ' (Cancelled booking)' : ''}`,
          bookingId: b.id,
          bookingRef: b.bookingReference
        });
      }
      }
    }

    // Transform Expenses into Transaction Records
    for (const e of allExpenses) {
      transactions.push({
        id: `tx_exp_${e.id}`,
        date: e.date || (e.createdAt ? e.createdAt.split('T')[0] : new Date().toISOString().split('T')[0]),
        type: 'expense',
        typeLabel: `Expense (${e.category})`,
        title: e.description || `Expense: ${e.category}`,
        clientOrPayee: e.description,
        serviceOrCategory: e.category,
        amount: -Number(e.amount || 0),
        status: 'Completed',
        paymentMethod: e.paymentMethod || 'Mobile Money',
        notes: [e.receiptRef ? `Receipt: ${e.receiptRef}` : '', e.notes || ''].filter(Boolean).join(' - ') || undefined,
        expenseId: e.id
      });
    }

    // Expense corrections are separate immutable ledger entries. Their signed
    // value is inverted for cash-flow presentation: a negative expense correction
    // appears as a positive cash-flow adjustment.
    for (const adjustment of allAdjustments) {
      const original = expensesById.get(adjustment.expenseId);
      transactions.push({
        id: 'tx_adj_' + adjustment.id,
        date: adjustment.date,
        type: 'adjustment',
        typeLabel: 'Expense Adjustment',
        title: 'Adjustment - ' + (original?.description || 'Expense'),
        clientOrPayee: original?.description || 'Expense correction',
        serviceOrCategory: original?.category || 'Other',
        amount: -Number(adjustment.amount || 0),
        status: 'Completed',
        paymentMethod: adjustment.paymentMethod,
        notes: [adjustment.reason, adjustment.reference ? 'Ref: ' + adjustment.reference : '', adjustment.notes || ''].filter(Boolean).join(' - '),
        expenseId: adjustment.expenseId
      });
    }

    let result = transactions;

    if (filter) {
      if (filter.type && filter.type !== 'all') {
        if (filter.type === 'income') {
          result = result.filter(t => t.type !== 'expense' && t.type !== 'refund' && t.type !== 'adjustment');
        } else if (filter.type === 'expense') {
          result = result.filter(t => t.type === 'expense' || t.type === 'adjustment');
        } else {
          result = result.filter(t => t.type === filter.type);
        }
      }

      if (filter.status && filter.status !== 'all') {
        result = result.filter(t => t.status.toLowerCase() === filter.status!.toLowerCase());
      }

      if (filter.search) {
        const q = filter.search.toLowerCase().trim();
        result = result.filter(t =>
          (t.title && t.title.toLowerCase().includes(q)) ||
          (t.clientOrPayee && t.clientOrPayee.toLowerCase().includes(q)) ||
          (t.serviceOrCategory && t.serviceOrCategory.toLowerCase().includes(q)) ||
          (t.bookingRef && t.bookingRef.toLowerCase().includes(q)) ||
          (t.notes && t.notes.toLowerCase().includes(q)) ||
          (t.paymentMethod && t.paymentMethod.toLowerCase().includes(q))
        );
      }

      let filterStart = filter.startDate;
      let filterEnd = filter.endDate;
      if (filter.timeRange && !filterStart && !filterEnd) {
        const resolved = resolveDateFilter(filter.timeRange);
        filterStart = resolved.startDate;
        filterEnd = resolved.endDate;
      }

      if (filterStart || filterEnd) {
        result = result.filter(t => !t.legacyDateUnknown && isDateInRange(t.date, filterStart, filterEnd));
      }
    }

    result.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    if (filter?.limit && filter.limit > 0) {
      result = result.slice(0, filter.limit);
    }

    return result;
  }
}

export const db = new Database();
