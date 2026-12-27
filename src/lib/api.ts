import {
  InquiryFormData,
  Inquiry,
  Booking,
  Client,
  AdminUser,
  DashboardStats,
  PortfolioItem,
  ServiceItem,
  SiteConfig,
  AuditLog,
  FinancialEvent,
  BookingQuoteAmendment,
  InquiryStatus,
  BookingStatus,
  PaymentStatus,
  Expense,
  FinanceOverviewStats,
  FinancialTransaction,
  FinanceAnalyticsData,
  ExpenseAdjustment
} from '../types';

const TOKEN_STORAGE_KEY = 'ninetiesshots_admin_token';

export function getStoredAdminToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setStoredAdminToken(token: string, remember: boolean = true): void {
  if (remember) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  }
}

export function clearStoredAdminToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

function getAuthHeaders(): HeadersInit {
  const token = getStoredAdminToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
}

export interface AdminStorageDiagnostic {
  available: boolean;
  activeStorageMode: string;
  storageProvider: string;
  cloudName: string;
  folder: string;
  configured: boolean;
  diagnosticInfo: string;
  error?: string;
}

export async function getAdminStorageDiagnostics(): Promise<{
  database: { healthy: boolean; status: string };
  media: AdminStorageDiagnostic;
}> {
  const [healthResponse, mediaResponse] = await Promise.all([
    fetch('/api/health', { cache: 'no-store' }),
    fetch('/api/admin/portfolio/storage-status', {
      method: 'GET',
      headers: getAuthHeaders(),
      cache: 'no-store'
    })
  ]);

  const health = await healthResponse.json().catch(() => ({}));
  const media = await mediaResponse.json().catch(() => ({}));

  if (!mediaResponse.ok) {
    const message = media?.message || media?.error || `Storage diagnostics failed (HTTP ${mediaResponse.status}).`;
    throw new Error(message);
  }

  return {
    database: {
      healthy: healthResponse.ok && health?.status === 'ok',
      status: health?.status || `HTTP ${healthResponse.status}`
    },
    media: media as AdminStorageDiagnostic
  };
}

// ==================== PUBLIC API ====================
export async function submitInquiry(formData: {
  clientName: string;
  email: string;
  phone?: string;
  shootType: string;
  preferredDate?: string;
  location?: string;
  budgetRange?: string;
  message: string;
}): Promise<{ success: boolean; reference: string; inquiry?: Inquiry }> {
  const res = await fetch('/api/inquiries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(formData)
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({ error: 'Submission failed' }));
    throw new Error(errorData.error || 'Failed to submit project inquiry.');
  }

  return res.json();
}

export async function getPublicData(): Promise<{
  portfolio: PortfolioItem[];
  services: ServiceItem[];
  settings: any;
}> {
  try {
    const [pRes, sRes, cRes] = await Promise.all([
      fetch('/api/public/portfolio'),
      fetch('/api/public/services'),
      fetch('/api/public/config', { cache: 'no-store' })
    ]);

    const portfolio = pRes.ok ? await pRes.json() : [];
    const services = sRes.ok ? await sRes.json() : [];
    const settings = cRes.ok ? await cRes.json() : null;

    return { portfolio, services, settings };
  } catch (err) {
    return { portfolio: [], services: [], settings: null };
  }
}

export async function fetchPublicConfig(): Promise<Partial<SiteConfig>> {
  const res = await fetch('/api/public/config', { cache: 'no-store' });
  if (!res.ok) throw new Error('Failed to load public config');
  return res.json();
}

export async function fetchPublicPortfolio(): Promise<PortfolioItem[]> {
  const res = await fetch('/api/public/portfolio');
  if (!res.ok) throw new Error('Failed to load portfolio');
  return res.json();
}

export async function fetchPublicServices(): Promise<ServiceItem[]> {
  const res = await fetch('/api/public/services');
  if (!res.ok) throw new Error('Failed to load services');
  return res.json();
}

export async function trackEvent(
  eventType: string,
  metadata?: Record<string, any>
): Promise<void> {
  try {
    await fetch('/api/analytics/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType, metadata })
    });
  } catch {
    // Silent
  }
}

export const trackAnalyticsEvent = trackEvent;

// ==================== ADMIN AUTH ====================
export async function loginAdmin(
  username: string,
  password: string,
  remember: boolean = true
): Promise<{ user: AdminUser; token: string }> {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Invalid login credentials' }));
    throw new Error(err.error || 'Authentication failed');
  }

  const data = await res.json();
  setStoredAdminToken(data.token, remember);
  return data;
}

export async function adminLogout(): Promise<void> {
  try {
    const res = await fetch('/api/admin/logout', {
      method: 'POST',
      headers: getAuthHeaders()
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: 'The server could not confirm session revocation.' }));
      throw new Error(err.message || err.error || 'The server could not confirm session revocation.');
    }
  } finally {
    // Always remove this device's bearer token, even when server-side revocation
    // fails. The caller can then warn that the remote session may remain active.
    clearStoredAdminToken();
  }
}

export const logoutAdmin = adminLogout;

export async function checkAdminAuthSession(): Promise<{ authenticated: boolean; user?: AdminUser }> {
  const token = getStoredAdminToken();
  if (!token) return { authenticated: false };

  try {
    const res = await fetch('/api/admin/me', {
      headers: getAuthHeaders()
    });

    if (!res.ok) {
      clearStoredAdminToken();
      return { authenticated: false };
    }

    const data = await res.json();
    return { authenticated: true, user: data.user };
  } catch {
    return { authenticated: false };
  }
}

export async function getAdminMe(): Promise<{ user: AdminUser } | null> {
  const res = await checkAdminAuthSession();
  return res.user ? { user: res.user } : null;
}

export async function changeAdminPassword(
  currentPassword: string,
  newPassword: string
): Promise<{ success: boolean; message?: string; token?: string; user?: AdminUser }> {
  const res = await fetch('/api/admin/change-password', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ currentPassword, newPassword })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update password' }));
    throw new Error(err.error || 'Password update failed');
  }

  const data = await res.json();
  if (data.token) {
    setStoredAdminToken(data.token, true);
  }
  return data;
}

export async function revokeAllAdminSessions(
  keepCurrent: boolean = false
): Promise<{ success: boolean; revokedCount: number; message: string }> {
  const res = await fetch('/api/admin/sessions/revoke-all', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ keepCurrent })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to revoke sessions' }));
    throw new Error(err.error || 'Failed to revoke sessions');
  }

  const data = await res.json();
  if (!keepCurrent) {
    clearStoredAdminToken();
  }
  return data;
}

// ==================== ADMIN DASHBOARD ====================
export async function getAdminDashboard(): Promise<{
  stats: DashboardStats;
  recentInquiries: Inquiry[];
  upcomingBookings: Booking[];
}> {
  const res = await fetch('/api/admin/dashboard', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load dashboard data');
  return res.json();
}

export const getDashboardData = getAdminDashboard;

// ==================== INQUIRIES ====================
export async function getAdminInquiries(search?: string, status?: string): Promise<{ inquiries: Inquiry[] }> {
  const params = new URLSearchParams();
  if (search) params.append('search', search);
  if (status) params.append('status', status);

  const res = await fetch(`/api/admin/inquiries?${params.toString()}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load inquiries');
  const data = await res.json();
  return Array.isArray(data) ? { inquiries: data } : data;
}

export async function updateInquiryStatus(id: string, status: InquiryStatus): Promise<Inquiry> {
  const res = await fetch(`/api/admin/inquiries/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify({ status })
  });
  if (!res.ok) throw new Error('Failed to update inquiry status');
  return res.json();
}

export async function updateInquiryNotes(id: string, notes: string): Promise<Inquiry> {
  const res = await fetch(`/api/admin/inquiries/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify({ notes })
  });
  if (!res.ok) throw new Error('Failed to update inquiry notes');
  return res.json();
}

export async function updateAdminInquiry(id: string, updates: Partial<Inquiry>): Promise<Inquiry> {
  const res = await fetch(`/api/admin/inquiries/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(updates)
  });
  if (!res.ok) throw new Error('Failed to update inquiry');
  return res.json();
}

export async function convertInquiryToBooking(
  id: string,
  quoteAmount: number = 0,
  depositAmount: number = 0,
  notes?: string
): Promise<{ success: boolean; booking: Booking }> {
  const res = await fetch(`/api/admin/inquiries/${id}/convert-booking`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ quoteAmount, depositAmount, notes })
  });
  if (!res.ok) throw new Error('Failed to convert inquiry to booking');
  return res.json();
}

export async function deleteInquiry(id: string): Promise<void> {
  const res = await fetch(`/api/admin/inquiries/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to delete inquiry');
}

export const deleteAdminInquiry = deleteInquiry;

// ==================== BOOKINGS ====================
export async function getAdminBookings(search?: string, status?: string): Promise<{ bookings: Booking[] }> {
  const params = new URLSearchParams();
  if (search) params.append('search', search);
  if (status) params.append('status', status);

  const res = await fetch(`/api/admin/bookings?${params.toString()}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load bookings');
  const data = await res.json();
  return Array.isArray(data) ? { bookings: data } : data;
}

export async function createAdminBooking(bookingData: Partial<Booking>): Promise<Booking> {
  const res = await fetch('/api/admin/bookings', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(bookingData)
  });
  if (!res.ok) throw new Error('Failed to create booking');
  return res.json();
}

export async function updateAdminBooking(id: string, updates: Partial<Booking>): Promise<Booking> {
  const res = await fetch(`/api/admin/bookings/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(updates)
  });
  if (!res.ok) throw new Error('Failed to update booking');
  return res.json();
}

export async function amendAdminBookingQuote(id: string, input: {
  newQuoteAmount: number;
  reason: string;
  clientAccepted: true;
  acceptanceChannel: 'WhatsApp' | 'Phone' | 'Email' | 'In person' | 'Other';
  idempotencyKey: string;
}): Promise<BookingQuoteAmendment> {
  const res = await fetch('/api/admin/bookings/' + encodeURIComponent(id) + '/quote-amendments', {
    method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(input)
  });
  let data: any;
  try { data = await res.json(); }
  catch { throw new Error(res.ok ? 'Amendment response was unreadable; it may have committed. Retry with the same details and idempotency key.' : 'Failed to amend quote; verify the result before retrying with the same idempotency key.'); }
  if (!res.ok) throw new Error(data.message || data.error || 'Failed to amend booking quote');
  if (!data || typeof data.id !== 'string') throw new Error('Amendment response was invalid; it may have committed. Retry with the same details and idempotency key.');
  return data;
}
export async function recordBookingPayment(id: string, input: {
  amount: number;
  component: 'deposit' | 'additional_payment' | 'final_payment';
  eventDate: string;
  paymentMethod: string;
  reference?: string;
  notes?: string;
  idempotencyKey: string;
}): Promise<FinancialEvent> {
  const res = await fetch(`/api/admin/bookings/${encodeURIComponent(id)}/payments`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(input)
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    if (res.ok) throw new Error('Payment response was unreadable; the operation may have committed. Retry with the same idempotency key.');
    throw new Error('Failed to record payment; verify the result before retrying with the same idempotency key.');
  }
  if (!res.ok) throw new Error(data.message || data.error || 'Failed to record payment');
  if (!data || typeof data.id !== 'string') {
    throw new Error('Payment response was invalid; the operation may have committed. Retry with the same idempotency key.');
  }
  return data;
}

export async function recordBookingRefund(id: string, input: {
  amount: number;
  eventDate: string;
  paymentMethod: string;
  reference?: string;
  notes?: string;
  idempotencyKey: string;
}): Promise<FinancialEvent> {
  const res = await fetch(`/api/admin/bookings/${encodeURIComponent(id)}/refunds`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(input)
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    if (res.ok) throw new Error('Refund response was unreadable; the operation may have committed. Retry with the same idempotency key.');
    throw new Error('Failed to record refund; verify the result before retrying with the same idempotency key.');
  }
  if (!res.ok) throw new Error(data.message || data.error || 'Failed to record refund');
  if (!data || typeof data.id !== 'string') {
    throw new Error('Refund response was invalid; the operation may have committed. Retry with the same idempotency key.');
  }
  return data;
}

export async function deleteAdminBooking(id: string): Promise<void> {
  const res = await fetch(`/api/admin/bookings/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to delete booking');
}

// ==================== CLIENTS ====================
export async function getAdminClients(search?: string): Promise<{ clients: Client[] }> {
  const params = new URLSearchParams();
  if (search) params.append('search', search);

  const res = await fetch(`/api/admin/clients?${params.toString()}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load clients');
  const data = await res.json();
  return Array.isArray(data) ? { clients: data } : data;
}

export async function getAdminClientDetail(id: string): Promise<{ client: Client; inquiries: Inquiry[]; bookings: Booking[] }> {
  const res = await fetch(`/api/admin/clients/${id}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load client details');
  return res.json();
}

export async function updateClientNotes(id: string, notes: string): Promise<Client> {
  const res = await fetch(`/api/admin/clients/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify({ notes })
  });
  if (!res.ok) throw new Error('Failed to update client profile');
  return res.json();
}

export async function updateAdminClient(id: string, updates: Partial<Client>): Promise<Client> {
  const res = await fetch(`/api/admin/clients/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(updates)
  });
  if (!res.ok) throw new Error('Failed to update client profile');
  return res.json();
}

// ==================== PORTFOLIO ====================
export async function getAdminPortfolio(): Promise<{ portfolio: PortfolioItem[] }> {
  const res = await fetch('/api/admin/portfolio', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load portfolio');
  const data = await res.json();
  return Array.isArray(data) ? { portfolio: data } : data;
}

export async function createPortfolioItem(item: Partial<PortfolioItem>): Promise<PortfolioItem> {
  const res = await fetch('/api/admin/portfolio', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(item)
  });
  if (!res.ok) throw new Error('Failed to add portfolio image');
  return res.json();
}

export const addAdminPortfolioItem = createPortfolioItem;

export async function updatePortfolioItem(id: string, updates: Partial<PortfolioItem>): Promise<PortfolioItem> {
  const res = await fetch(`/api/admin/portfolio/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(updates)
  });
  if (!res.ok) throw new Error('Failed to update photograph');
  return res.json();
}

export const updateAdminPortfolioItem = updatePortfolioItem;

export async function deletePortfolioItem(id: string): Promise<void> {
  const res = await fetch(`/api/admin/portfolio/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to delete photograph');
}

export const deleteAdminPortfolioItem = deletePortfolioItem;

export async function setHeroPortfolioItem(id: string): Promise<void> {
  const res = await fetch(`/api/admin/portfolio/${id}/set-hero`, {
    method: 'POST',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to set hero photograph');
}

export const setHeroPhotograph = setHeroPortfolioItem;

export async function setPhotographerPortrait(url: string, alt?: string): Promise<void> {
  const res = await fetch('/api/admin/portfolio/portrait', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ url, alt })
  });
  if (!res.ok) throw new Error('Failed to set photographer portrait');
}

export async function uploadPortfolioImage(file: File): Promise<{
  url: string;
  filename: string;
  size: number;
  mimeType: string;
  storageProvider: string;
  browserNotice?: string;
}> {
  const token = getStoredAdminToken();
  const formData = new FormData();
  formData.append('image', file);

  const res = await fetch('/api/admin/portfolio/upload', {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: formData
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({ error: 'Upload failed' }));
    throw new Error(errorData.error || 'Failed to upload image');
  }

  return res.json();
}

// ==================== SERVICES ====================
export async function getAdminServices(): Promise<{ services: ServiceItem[] }> {
  const res = await fetch('/api/admin/services', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load services');
  const data = await res.json();
  return Array.isArray(data) ? { services: data } : data;
}

export async function createAdminService(service: Partial<ServiceItem>): Promise<ServiceItem> {
  const res = await fetch('/api/admin/services', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(service)
  });
  if (!res.ok) throw new Error('Failed to add service');
  return res.json();
}

export const addAdminService = createAdminService;

export async function updateAdminService(id: string, updates: Partial<ServiceItem>): Promise<ServiceItem> {
  const res = await fetch(`/api/admin/services/${id}`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(updates)
  });
  if (!res.ok) throw new Error('Failed to update service');
  return res.json();
}

export async function deleteAdminService(id: string): Promise<void> {
  const res = await fetch(`/api/admin/services/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to delete service');
}

// ==================== SETTINGS ====================
export async function getAdminSettings(): Promise<{ settings: any }> {
  const res = await fetch('/api/admin/settings', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load settings');
  const data = await res.json();
  return data.settings ? data : { settings: data };
}

export async function updateAdminSettings(settings: Partial<any>): Promise<{ settings: any }> {
  const res = await fetch('/api/admin/settings', {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify(settings)
  });
  if (!res.ok) throw new Error('Failed to update settings');
  return res.json();
}

// ==================== ANALYTICS & AUDIT ====================
export async function getAdminAnalytics(): Promise<{ analytics: any }> {
  const res = await fetch('/api/admin/analytics', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load analytics');
  const data = await res.json();
  return data.analytics ? data : { analytics: data };
}

export async function getAdminAuditLogs(): Promise<{ logs: AuditLog[] }> {
  const res = await fetch('/api/admin/audit-logs', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load activity logs');
  const data = await res.json();
  return Array.isArray(data) ? { logs: data } : data;
}

// ==================== CURRENCY CONVERSION ====================
export async function getExchangeRates(base?: string): Promise<{
  targetCurrency: 'GHS';
  targetSymbol: 'GH₵';
  rates: Record<string, { rate: number; isLive: boolean; lastUpdated: string; provider: string; error?: string }>;
  supportedCurrencies: { code: string; name: string; symbol: string; flag: string }[];
}> {
  const url = base ? `/api/admin/currency/rates?base=${encodeURIComponent(base)}` : '/api/admin/currency/rates';
  const res = await fetch(url, { headers: getAuthHeaders() });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch rates' }));
    throw new Error(err.error || 'Failed to fetch exchange rates');
  }
  return res.json();
}

export async function convertCurrencyAdmin(
  amount: number,
  fromCurrency: string,
  manualRate?: number,
  note?: string
): Promise<{
  success: boolean;
  conversion: any;
  formattedOriginal: string;
  formattedGHS: string;
}> {
  const res = await fetch('/api/admin/currency/convert', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ amount, fromCurrency, manualRate, note })
  });

  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Exchange rate unavailable');
  }

  return data;
}

export async function getConversionHistory(): Promise<any[]> {
  const res = await fetch('/api/admin/currency/history', { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Failed to load conversion history');
  return res.json();
}

export async function clearConversionHistory(): Promise<void> {
  const res = await fetch('/api/admin/currency/history/clear', {
    method: 'POST',
    headers: getAuthHeaders()
  });
  if (!res.ok) throw new Error('Failed to clear conversion history');
}

// ==================== FINANCE & EXPENSES API ====================
export async function getFinanceOverview(params?: {
  timeRange?: string;
  startDate?: string;
  endDate?: string;
}): Promise<FinanceOverviewStats> {
  const query = new URLSearchParams();
  if (params?.timeRange) query.set('timeRange', params.timeRange);
  if (params?.startDate) query.set('startDate', params.startDate);
  if (params?.endDate) query.set('endDate', params.endDate);

  const url = `/api/admin/finance/overview${query.toString() ? '?' + query.toString() : ''}`;
  const res = await fetch(url, { headers: getAuthHeaders() });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch financial overview' }));
    throw new Error(err.error || 'Failed to fetch financial overview');
  }
  return res.json();
}

export async function getFinanceAnalytics(params?: {
  timeRange?: string;
  startDate?: string;
  endDate?: string;
}): Promise<FinanceAnalyticsData> {
  const query = new URLSearchParams();
  if (params?.timeRange) query.set('timeRange', params.timeRange);
  if (params?.startDate) query.set('startDate', params.startDate);
  if (params?.endDate) query.set('endDate', params.endDate);

  const url = `/api/admin/finance/analytics${query.toString() ? '?' + query.toString() : ''}`;
  const res = await fetch(url, { headers: getAuthHeaders() });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch financial analytics' }));
    throw new Error(err.error || 'Failed to fetch financial analytics');
  }
  return res.json();
}

export async function getFinancialTransactions(params?: {
  search?: string;
  type?: string;
  status?: string;
  timeRange?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}): Promise<FinancialTransaction[]> {
  const query = new URLSearchParams();
  if (params?.search) query.set('search', params.search);
  if (params?.type) query.set('type', params.type);
  if (params?.status) query.set('status', params.status);
  if (params?.timeRange) query.set('timeRange', params.timeRange);
  if (params?.startDate) query.set('startDate', params.startDate);
  if (params?.endDate) query.set('endDate', params.endDate);
  if (params?.limit) query.set('limit', String(params.limit));

  const url = `/api/admin/finance/transactions${query.toString() ? '?' + query.toString() : ''}`;
  const res = await fetch(url, { headers: getAuthHeaders() });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch financial transactions' }));
    throw new Error(err.error || 'Failed to fetch financial transactions');
  }
  return res.json();
}

export async function getAdminExpenses(params?: {
  category?: string;
  search?: string;
  timeRange?: string;
  startDate?: string;
  endDate?: string;
  paymentMethod?: string;
}): Promise<Expense[]> {
  const query = new URLSearchParams();
  if (params?.category) query.set('category', params.category);
  if (params?.search) query.set('search', params.search);
  if (params?.timeRange) query.set('timeRange', params.timeRange);
  if (params?.startDate) query.set('startDate', params.startDate);
  if (params?.endDate) query.set('endDate', params.endDate);
  if (params?.paymentMethod) query.set('paymentMethod', params.paymentMethod);

  const url = `/api/admin/expenses${query.toString() ? '?' + query.toString() : ''}`;
  const res = await fetch(url, { headers: getAuthHeaders() });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch expenses' }));
    throw new Error(err.error || 'Failed to fetch expenses');
  }
  return res.json();
}

export async function createAdminExpense(data: Partial<Expense>): Promise<Expense> {
  const res = await fetch('/api/admin/expenses', {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(data)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to create expense' }));
    throw new Error(err.error || 'Failed to create expense');
  }
  return res.json();
}

export async function updateAdminExpense(id: string, data: Partial<Expense>): Promise<Expense> {
  const res = await fetch(`/api/admin/expenses/${id}`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(data)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update expense' }));
    throw new Error(err.error || 'Failed to update expense');
  }
  return res.json();
}

export async function createAdminExpenseAdjustment(id: string, input: {
  amount: number;
  date: string;
  reason: string;
  paymentMethod: string;
  reference?: string;
  notes?: string;
  idempotencyKey: string;
}): Promise<ExpenseAdjustment> {
  const res = await fetch(`/api/admin/expenses/${encodeURIComponent(id)}/adjustments`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(input)
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    if (res.ok) throw new Error('Expense adjustment response was unreadable; the operation may have committed. Retry with the same idempotency key.');
    throw new Error('Failed to record expense adjustment; verify the result before retrying with the same idempotency key.');
  }
  if (!res.ok) throw new Error(data.message || data.error || 'Failed to record expense adjustment');
  if (!data || typeof data.id !== 'string') {
    throw new Error('Expense adjustment response was invalid; the operation may have committed. Retry with the same idempotency key.');
  }
  return data;
}

export async function getAdminExpenseAdjustments(): Promise<ExpenseAdjustment[]> {
  const res = await fetch('/api/admin/expense-adjustments', { headers: getAuthHeaders() });
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error('Failed to read expense adjustment history');
  }
  if (!res.ok) throw new Error(data.message || data.error || 'Failed to load expense adjustments');
  if (!Array.isArray(data)) throw new Error('Expense adjustment history response was invalid');
  return data;
}

export async function deleteAdminExpense(id: string): Promise<void> {
  const res = await fetch(`/api/admin/expenses/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders()
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to delete expense' }));
    throw new Error(err.error || 'Failed to delete expense');
  }
}
