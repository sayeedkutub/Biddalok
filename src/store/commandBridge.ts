import { isDesktopApp } from './sqliteBridge';
import { db as dexieDb, queryStudentsIndexed } from '../db/database';
import { assertPermission, AuthorizationError, isSecurityBypassEnabled } from '../security/guard';
import { hasRolePermission, Permission } from '../security/permissions';
import { useAuthStore } from './useAuthStore';

const hasIndexedDbRuntime = (): boolean => typeof indexedDB !== 'undefined';

const PUBLIC_BRANDING_SETTING_KEYS = new Set([
  'institution',
  'language',
  'theme',
  'onboardingState',
  'fontSettings',
]);

const NON_ADMIN_READABLE_SETTING_KEYS = new Set([
  'institution',
  'language',
  'theme',
  'onboardingState',
  'fontSettings',
  'academicSettings',
  'examRankingPolicy',
  'idCardSettings',
  'studentIdCardSettings',
  'websiteConfig',
  'masterData',
]);

// Settings that may contain credentials or security-sensitive provider details.
// Compared case-insensitively after trimming so padded/aliased keys cannot bypass guards.
// Only roles with `institution:edit_settings` may write/delete/read them via protected endpoints.
const ADMIN_ONLY_SETTING_KEYS = new Set([
  'smsgatewayconfig',
]);

const ONBOARDING_WRITABLE_SETTING_KEYS = new Set([
  'institution',
  'whiteLabel',
  'onboardingState',
  'systemFontSettings',
  'uiPreferences',
  'authorityLogos',
  'academicClasses',
  'academicGroups',
  'academicSections',
  'academicSessions',
  'admissionYears',
  'curriculums',
  'curriculumMappings',
  'masterSubjects',
]);

/**
 * Canonicalizes logical domain aliases so `systemSettings` (Dexie table name) and
 * `system_settings` (logical domain used by DatabaseProvider) are handled identically.
 */
function normalizeDomain(domain: string): string {
  const trimmed = String(domain || '').trim();
  if (trimmed === 'system_settings' || trimmed === 'systemSettings') return 'system_settings';
  return trimmed;
}

function normalizeSettingKey(key: unknown): string {
  return String(key ?? '').trim();
}

function isProtectedSettingKey(key: unknown): boolean {
  return ADMIN_ONLY_SETTING_KEYS.has(normalizeSettingKey(key).toLowerCase());
}

function collectMutationSettingKeys(action: string, payload: any): string[] {
  if (action === 'insert' || action === 'insertOrReplace' || action === 'saveSettings') {
    const key = payload && typeof payload === 'object' ? payload.key : '';
    return [normalizeSettingKey(key)];
  }
  if (action === 'bulkInsertOrReplace') {
    const items = Array.isArray(payload) ? payload : (payload?.items || []);
    if (!Array.isArray(items)) return [];
    return items.map((item: any) => normalizeSettingKey(item?.key));
  }
  if (action === 'delete') {
    const id = typeof payload === 'string' ? payload : payload?.id;
    return [normalizeSettingKey(id)];
  }
  if (action === 'bulkDelete') {
    const ids = Array.isArray(payload) ? payload : (payload?.ids || []);
    if (!Array.isArray(ids)) return [];
    return ids.map((id: any) => normalizeSettingKey(id));
  }
  return [];
}

function assertProtectedSettingsWriteAllowed(action: string, domain: string, payload: any): void {
  if (isSecurityBypassEnabled()) return;
  if (normalizeDomain(domain) !== 'system_settings') return;

  const keys = collectMutationSettingKeys(action, payload);
  const hasProtectedKey = keys.some((key) => isProtectedSettingKey(key));

  if (hasProtectedKey) {
    assertPermission(
      'institution:edit_settings',
      `Update protected system setting (${action})`
    );
    return;
  }

  // Default-deny unauthenticated settings writes except explicit onboarding-safe keys.
  const auth = useAuthStore.getState();
  const hasAuthenticatedSession = Boolean(auth.isAuthenticated && auth.activeRole);
  if (!hasAuthenticatedSession) {
    const unsafeKeys = keys.filter((key) => !key || !ONBOARDING_WRITABLE_SETTING_KEYS.has(key));
    if (unsafeKeys.length > 0) {
      assertPermission(
        'institution:edit_settings',
        `Update system setting (${action})`
      );
    }
  }
}

const SENSITIVE_STAFF_FIELDS = [
  'bankAccount',
  'bankName',
  'routingNo',
  'nid',
  'basicSalary',
  'grossSalary',
  'netSalary',
  'payCode',
  'mobile',
  'email',
  'salary',
] as const;

function redactStaffRecord(row: Record<string, any>): Record<string, any> {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  for (const field of SENSITIVE_STAFF_FIELDS) {
    if (field in copy) {
      delete copy[field];
    }
  }
  return copy;
}

function getBrowserMutationPermission(action: string, domain: string): Permission | null {
  if (domain === 'students') {
    if (action === 'delete' || action === 'bulkDelete') return 'students:delete';
    if (action === 'insert') return 'students:create';
    if (action === 'insertOrReplace' || action === 'bulkInsertOrReplace') return 'students:edit';
  }
  if (domain === 'staff') {
    if (
      action === 'insertOrReplace' ||
      action === 'bulkInsertOrReplace' ||
      action === 'delete' ||
      action === 'bulkDelete'
    ) {
      return 'hr:manage_staff';
    }
  }
  if (domain === 'examResults') {
    if (
      action === 'insertOrReplace' ||
      action === 'bulkInsertOrReplace' ||
      action === 'delete' ||
      action === 'bulkDelete'
    ) {
      return 'examination:marks_entry';
    }
  }
  return null;
}

async function assertStudentWritePermission(action: string, payload: any): Promise<void> {
  if (isSecurityBypassEnabled()) return;
  if (action === 'delete' || action === 'bulkDelete') {
    assertPermission('students:delete', `Browser DB ${action} on students`);
    return;
  }
  if (action === 'insert') {
    assertPermission('students:create', `Browser DB insert on students`);
    return;
  }
  if (action === 'insertOrReplace') {
    const id = payload?.id;
    let exists = false;
    if (id && hasIndexedDbRuntime()) {
      try {
        exists = Boolean(await dexieDb.students.get(id));
      } catch {
        exists = false;
      }
    }
    assertPermission(exists ? 'students:edit' : 'students:create', `Browser DB ${action} on students`);
    return;
  }
  if (action === 'bulkInsertOrReplace') {
    const items = Array.isArray(payload) ? payload : (payload?.items || []);
    let hasNew = false;
    let hasExisting = false;
    if (hasIndexedDbRuntime()) {
      for (const item of items) {
        if (!item?.id) {
          hasNew = true;
          continue;
        }
        try {
          const existing = await dexieDb.students.get(item.id);
          if (existing) hasExisting = true;
          else hasNew = true;
        } catch {
          hasNew = true;
        }
      }
    } else {
      hasNew = true;
    }
    if (hasNew) assertPermission('students:create', `Browser DB ${action} (create) on students`);
    if (hasExisting) assertPermission('students:edit', `Browser DB ${action} (edit) on students`);
  }
}

async function assertExamResultMutationAllowed(action: string, payload: any): Promise<void> {
  if (isSecurityBypassEnabled()) return;
  assertPermission('examination:marks_entry', `Browser DB ${action} on examResults`);

  const authState = useAuthStore.getState();
  if (authState.activeRole === 'super_admin') {
    return;
  }

  // Collect all affected examIds from payload or persisted Dexie rows (for delete/bulkDelete)
  const affectedExamIds = new Set<string>();
  let hasUnresolvedExamId = false;

  if (action === 'insertOrReplace') {
    if (payload?.examId) affectedExamIds.add(String(payload.examId));
    else hasUnresolvedExamId = true;
  } else if (action === 'bulkInsertOrReplace') {
    const items = Array.isArray(payload) ? payload : (payload?.items || []);
    for (const item of items) {
      if (item?.examId) affectedExamIds.add(String(item.examId));
      else hasUnresolvedExamId = true;
    }
  } else if (action === 'delete') {
    const id = typeof payload === 'string' ? payload : (payload?.id || '');
    if (id && hasIndexedDbRuntime()) {
      const existing = await dexieDb.examResults.get(id);
      if (existing) {
        if (existing.examId) affectedExamIds.add(String(existing.examId));
        else hasUnresolvedExamId = true;
      }
    }
  } else if (action === 'bulkDelete') {
    const ids = Array.isArray(payload) ? payload : (payload?.ids || []);
    if (ids.length > 0 && hasIndexedDbRuntime()) {
      const existingRows = await dexieDb.examResults.bulkGet(ids);
      for (const existing of existingRows) {
        if (existing) {
          if (existing.examId) affectedExamIds.add(String(existing.examId));
          else hasUnresolvedExamId = true;
        }
      }
    }
  }

  if (hasUnresolvedExamId) {
    throw new AuthorizationError(
      'FORBIDDEN',
      'Access denied: Exam status could not be verified for this result mutation.',
      'examination:marks_entry'
    );
  }

  if (affectedExamIds.size === 0) {
    return;
  }

  // Resolve authoritative examTerms from Zustand store and/or Dexie
  const termMap = new Map<string, { status?: string }>();
  try {
    const { useAppStore } = await import('./useAppStore');
    const storeTerms = useAppStore.getState().examTerms || [];
    for (const t of storeTerms) {
      if (t?.id) termMap.set(String(t.id), t);
    }
  } catch {
    // ignore circular import fallback
  }

  if (hasIndexedDbRuntime()) {
    try {
      const dbTerms = (dexieDb as any).examTerms ? await (dexieDb as any).examTerms.toArray() : [];
      for (const t of dbTerms) {
        if (t?.id && !termMap.has(String(t.id))) {
          termMap.set(String(t.id), t);
        }
      }
    } catch {
      // ignore if examTerms table unavailable in pure-Node
    }
  }

  const protectedStatuses = new Set(['published', 'approved', 'locked']);
  for (const examId of affectedExamIds) {
    const term = termMap.get(examId);
    const status = String(term?.status || '').toLowerCase().trim();
    if (!term || !status || protectedStatuses.has(status)) {
      throw new AuthorizationError(
        'FORBIDDEN',
        `Access denied: Only super_admin may modify or delete results for published, approved, locked, or unverified exam (${examId}).`,
        'examination:marks_entry'
      );
    }
  }
}

function assertBrowserReadAllowed(domain: string): { isAuthenticated: boolean; role: string | null } {
  if (isSecurityBypassEnabled()) {
    return { isAuthenticated: true, role: 'super_admin' };
  }

  const authState = useAuthStore.getState();
  const isAuth =
    Boolean(authState.isAuthenticated) &&
    Boolean(authState.activeRole) &&
    authState.currentUser?.isActive !== false &&
    (!authState.sessionExpiresAt || Date.now() <= authState.sessionExpiresAt);

  if (!isAuth) {
    if (domain === 'system_settings') {
      return { isAuthenticated: false, role: null };
    }
    throw new AuthorizationError(
      'UNAUTHENTICATED',
      `Access denied: Authentication required to read ${domain}.`,
      'view:dashboard'
    );
  }

  return { isAuthenticated: true, role: authState.activeRole };
}

// Pure-Node (no indexedDB AND no localStorage) fallback ONLY for unit tests running without browser APIs.
// Whenever indexedDB or localStorage exists, durable writes are strictly required and quota/write errors ALWAYS throw.
const pureNodeMemorySettings = new Map<string, string>();

function isMissingIndexedDbApiError(err: unknown): boolean {
  const msg = String((err as any)?.message || '') + ' ' + String((err as any)?.inner?.message || '');
  return (err as any)?.name === 'MissingAPIError' || msg.includes('MissingAPIError') || msg.includes('IndexedDB API missing');
}

async function readAllBrowserSystemSettings(): Promise<Array<{ key: string; value: string }>> {
  if (hasIndexedDbRuntime()) {
    try {
      // Canonical single authority: read directly from Dexie systemSettings without silent localStorage backfill
      const dexieRows = await dexieDb.systemSettings.toArray();
      return dexieRows
        .filter((row) => row && typeof row.key === 'string')
        .map((row) => ({ key: row.key, value: row.value }));
    } catch (err) {
      if (!isMissingIndexedDbApiError(err)) throw err;
    }
  }

  // Fallback only when IndexedDB API is absent in Node unit test runner
  if (typeof localStorage !== 'undefined' && typeof localStorage.length === 'number') {
    const all: Array<{ key: string; value: string }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const lsKey = localStorage.key(i);
      if (lsKey && lsKey.startsWith('biddalok_setting_')) {
        const rawKey = lsKey.replace('biddalok_setting_', '');
        const val = localStorage.getItem(lsKey);
        if (val !== null) {
          all.push({ key: rawKey, value: val });
        }
      }
    }
    return all;
  }

  const all: Array<{ key: string; value: string }> = [];
  pureNodeMemorySettings.forEach((value, key) => all.push({ key, value }));
  return all;
}

async function writeBrowserSystemSetting(key: string, value: unknown): Promise<{ success: true }> {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) {
    throw new Error('System setting key is required.');
  }
  const valStr = typeof value === 'string' ? value : JSON.stringify(value);

  if (hasIndexedDbRuntime()) {
    try {
      const updatedAt = new Date().toISOString();
      await dexieDb.systemSettings.put({ key: cleanKey, value: valStr, updatedAt });
      // Durable read-back verification before claiming success
      const verified = await dexieDb.systemSettings.get(cleanKey);
      if (!verified || verified.value !== valStr) {
        throw new Error(`Durable settings read-back verification failed for key: ${cleanKey}`);
      }
      return { success: true };
    } catch (err) {
      if (!isMissingIndexedDbApiError(err)) throw err;
    }
  }

  // When localStorage exists (e.g. Node test with mocked localStorage), fail loudly if setItem throws (e.g. QuotaExceededError)
  if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
    localStorage.setItem(`biddalok_setting_${cleanKey}`, valStr);
    return { success: true };
  }

  // Pure Node test runner without indexedDB or localStorage
  pureNodeMemorySettings.set(cleanKey, valStr);
  return { success: true };
}

export const executeCommand = async <T = any>(action: string, domain: string, payload: any = {}): Promise<T> => {
  const canonicalDomain = normalizeDomain(domain);

  if (isDesktopApp() && (window as any).desktopApi?.db?.invoke) {
    const token = localStorage.getItem('sessionToken') || '';
    const result = await (window as any).desktopApi.db.invoke(action, canonicalDomain, payload, token);
    if (!result.success) throw new Error(result.error);
    return result.data !== undefined ? result.data : result;
  }

  // Browser/PWA Authoritative Adapter (Dexie)
  const isMutation =
    action === 'insert' ||
    action === 'insertOrReplace' ||
    action === 'saveSettings' ||
    action === 'bulkInsertOrReplace' ||
    action === 'delete' ||
    action === 'bulkDelete';

  if (isMutation) {
    assertProtectedSettingsWriteAllowed(action, canonicalDomain, payload);
    if (canonicalDomain === 'students') {
      await assertStudentWritePermission(action, payload);
    } else if (canonicalDomain === 'examResults') {
      await assertExamResultMutationAllowed(action, payload);
    } else {
      const requiredPerm = getBrowserMutationPermission(action, canonicalDomain);
      if (requiredPerm) {
        assertPermission(requiredPerm, `Browser DB ${action} on ${canonicalDomain}`);
      }
    }
  }

  if (action === 'queryStudents') {
    assertBrowserReadAllowed('students');
    const allFiltered = await queryStudentsIndexed(payload.filters);
    const total = allFiltered.length;
    let limit = payload.limit || 50;
    if (limit === -1) limit = total;
    const paginated = allFiltered.slice(payload.offset || 0, (payload.offset || 0) + limit);
    return { data: paginated, total } as unknown as T;
  }

  if (action === 'getProtectedSetting') {
    const key = normalizeSettingKey(payload?.key);
    if (!isProtectedSettingKey(key)) {
      throw new Error('Unsupported protected setting key.');
    }
    assertPermission('institution:edit_settings', 'Read protected system setting');
    const rows = await readAllBrowserSystemSettings();
    const row = rows.find((r) => normalizeSettingKey(r.key) === key);
    return (row ? { key: row.key, value: row.value } : null) as unknown as T;
  }

  if (action === 'getSmsGatewayStatus') {
    // Non-secret live-configuration marker for queue workers: authenticated users only,
    // never returns API keys or endpoint credentials.
    assertBrowserReadAllowed('sms_gateway_status');
    const rows = await readAllBrowserSystemSettings();
    const row = rows.find((r) => isProtectedSettingKey(r.key));
    if (!row) {
      return { exists: false, enabled: false } as unknown as T;
    }
    let enabled = false;
    try {
      const parsed = JSON.parse(row.value);
      enabled = Boolean(parsed && typeof parsed === 'object' && parsed.enabled === true);
    } catch {
      enabled = false;
    }
    return { exists: true, enabled } as unknown as T;
  }

  if (action === 'getAll') {
    if (canonicalDomain === 'messageQueue') {
      assertPermission('communication:send_sms', 'Read message queue');
    }
    const readCtx = assertBrowserReadAllowed(canonicalDomain);
    if (canonicalDomain === 'system_settings') {
      const allSettings = (await readAllBrowserSystemSettings()).filter(
        (row) => !isProtectedSettingKey(row.key)
      );
      if (!readCtx.isAuthenticated) {
        return allSettings.filter((row) =>
          PUBLIC_BRANDING_SETTING_KEYS.has(normalizeSettingKey(row.key))
        ) as unknown as T;
      }
      if (readCtx.role !== 'super_admin' && readCtx.role !== 'admin') {
        return allSettings.filter((row) =>
          NON_ADMIN_READABLE_SETTING_KEYS.has(normalizeSettingKey(row.key))
        ) as unknown as T;
      }
      return allSettings as unknown as T;
    }

    const rows = await (dexieDb as any)[canonicalDomain].toArray();
    if (canonicalDomain === 'staff' && readCtx.role && !hasRolePermission(readCtx.role as any, 'view:hr')) {
      return rows.map((r: any) => redactStaffRecord(r)) as unknown as T;
    }
    return rows as T;
  }

  if (action === 'insert' || action === 'insertOrReplace' || action === 'saveSettings') {
    if (canonicalDomain === 'system_settings') {
      const key = normalizeSettingKey(payload?.key);
      return (await writeBrowserSystemSetting(key, payload?.value)) as unknown as T;
    }
    await (dexieDb as any)[canonicalDomain].put(payload);
    return { success: true } as unknown as T;
  }

  if (action === 'bulkInsertOrReplace') {
    const items = Array.isArray(payload) ? payload : (payload.items || []);
    if (canonicalDomain === 'system_settings') {
      for (const item of items) {
        if (item && item.key) {
          await writeBrowserSystemSetting(normalizeSettingKey(item.key), item.value);
        }
      }
      return { success: true, count: items.length } as unknown as T;
    }
    if (items.length > 0) {
      await (dexieDb as any)[canonicalDomain].bulkPut(items);
    }
    return { success: true, count: items.length } as unknown as T;
  }

  if (action === 'delete') {
    if (canonicalDomain === 'system_settings') {
      const key = normalizeSettingKey(typeof payload === 'string' ? payload : payload?.id);
      if (key) {
        await dexieDb.systemSettings.delete(key);
      }
      return { success: true } as unknown as T;
    }
    const id = typeof payload === 'string' ? payload : (payload.id || '');
    if (id) {
      await (dexieDb as any)[canonicalDomain].delete(id);
    }
    return { success: true } as unknown as T;
  }

  if (action === 'bulkDelete') {
    if (canonicalDomain === 'system_settings') {
      const ids = Array.isArray(payload) ? payload : (payload.ids || []);
      const keys = ids.map((id: any) => normalizeSettingKey(id)).filter(Boolean);
      if (keys.length > 0) {
        await dexieDb.systemSettings.bulkDelete(keys);
      }
      return { success: true, count: keys.length } as unknown as T;
    }
    const ids = Array.isArray(payload) ? payload : (payload.ids || []);
    if (ids.length > 0) {
      await (dexieDb as any)[canonicalDomain].bulkDelete(ids);
    }
    return { success: true, count: ids.length } as unknown as T;
  }

  throw new Error('Unsupported command in browser adapter: ' + action);
};
