import {
  MessageQueueRecord,
  SmsGatewayAuthMode,
  SmsGatewayConfig,
  SmsGatewayMethod,
  SmsGatewayPostFormat,
} from '../types';
import { db } from '../db/database';
import { DatabaseProvider } from '../db/DatabaseProvider';
import { useAuthStore } from '../store/useAuthStore';
import { assertPermission, checkPermission } from '../security/guard';
import { recordAuditEvent } from '../security/auditLog';
import { getIsOnline } from '../utils/networkStatus';

/**
 * ============================================================================
 * Institutional Messaging Adapter (Offline-First, Opt-In Live SMS Gateway)
 * ============================================================================
 * - Default mode is the simulated `TestMessagingAdapter`: no network traffic,
 *   no data leaves the device unless the institution explicitly configures and
 *   enables a live HTTP SMS gateway in durable system settings.
 * - Live provider configuration is stored in `systemSettings` under the key
 *   `smsGatewayConfig` via `DatabaseProvider` (SQLite on Desktop, Dexie on Web).
 * - Secrets (API key / token) are never logged, never stored in audit details,
 *   and are masked in UI display.
 * - Queue lifecycle: queued -> submitted -> provider-accepted | delivered | failed.
 *   Network failures/timeouts keep the record queued with exponential backoff and
 *   a bounded `maxAttempts`; offline devices leave records queued untouched.
 */

export const SMS_GATEWAY_SETTINGS_KEY = 'smsGatewayConfig';

export const DEFAULT_SMS_TIMEOUT_MS = 15_000;
export const DEFAULT_SMS_MAX_ATTEMPTS = 3;
export const DEFAULT_SMS_RETRY_BASE_DELAY_MS = 30_000;
export const MIN_SMS_TIMEOUT_MS = 1_000;
export const MAX_SMS_TIMEOUT_MS = 60_000;
export const MIN_SMS_MAX_ATTEMPTS = 1;
export const MAX_SMS_MAX_ATTEMPTS = 10;
export const MIN_SMS_RETRY_BASE_DELAY_MS = 1_000;
export const MAX_SMS_RETRY_BASE_DELAY_MS = 3_600_000;
export const MAX_SMS_RETRY_DELAY_MS = 3_600_000;
export const STALE_SUBMITTED_LEASE_MS = 5 * 60_000;

export const MAX_PROVIDER_RESPONSE_LENGTH = 500;
export const MAX_SMS_RESPONSE_BYTES = 16 * 1024;
export const MAX_MATCHER_LENGTH = 200;
export const MAX_ENDPOINT_URL_LENGTH = 2048;
export const MAX_PAYLOAD_TEMPLATE_LENGTH = 4096;
export const MAX_API_KEY_LENGTH = 1024;
export const MIN_LIVE_API_KEY_LENGTH = 8;

export interface MessagingSendResult {
  status: MessageQueueRecord['status'];
  providerResponse?: string;
  /** True when the failure is transient (network/timeout) and the message should be retried. */
  retryable?: boolean;
  /** Human-readable error summary (never contains raw API keys). */
  error?: string;
}

export interface MessagingProvider {
  sendMessage(message: MessageQueueRecord): Promise<MessagingSendResult>;
}

export interface ProcessMessageQueueResult {
  processed: number;
  accepted: number;
  failed: number;
  retried: number;
  skipped: number;
}

export interface SmsGatewayValidationResult {
  valid: boolean;
  errors: string[];
  config: SmsGatewayConfig;
}

/**
 * Deterministic simulation adapter. Never performs network I/O.
 * Used by default (and in tests) when no live provider is configured.
 */
export class TestMessagingAdapter implements MessagingProvider {
  async sendMessage(message: MessageQueueRecord): Promise<MessagingSendResult> {
    // Deterministic test adapter: doesn't send live SMS. Avoid logging message PII.
    console.log('[TestMessagingAdapter] Simulated sending message:', message.id);
    return {
      status: 'provider-accepted',
      providerResponse: 'SIMULATED_SUCCESS_ID_12345',
    };
  }
}

/** Default simulated provider kept for backward compatibility. */
export const activeMessagingProvider: MessagingProvider = new TestMessagingAdapter();

export function createDefaultSmsGatewayConfig(): SmsGatewayConfig {
  return {
    enabled: false,
    providerName: '',
    endpointUrl: '',
    method: 'GET',
    authMode: 'query',
    apiKey: '',
    apiKeyHeader: 'Authorization',
    apiKeyHeaderPrefix: 'Bearer',
    apiKeyQueryParam: 'api_key',
    senderId: '',
    recipientParam: 'number',
    messageParam: 'message',
    senderParam: 'senderid',
    payloadTemplate: '',
    postFormat: 'form',
    successMatcher: '',
    failureMatcher: '',
    timeoutMs: DEFAULT_SMS_TIMEOUT_MS,
    maxAttempts: DEFAULT_SMS_MAX_ATTEMPTS,
    retryBaseDelayMs: DEFAULT_SMS_RETRY_BASE_DELAY_MS,
  };
}

function asRecord(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  return input as Record<string, unknown>;
}

function readTrimmedString(raw: Record<string, unknown>, key: string, fallback = ''): string {
  const value = raw[key];
  if (typeof value === 'string') return value.trim();
  return fallback;
}

function readRawString(raw: Record<string, unknown>, key: string, fallback = ''): string {
  const value = raw[key];
  if (typeof value === 'string') return value;
  return fallback;
}

function parseIntegerInRange(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  label: string,
  errors: string[]
): number {
  const value = raw[key];
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    errors.push(`${label} must be an integer between ${min} and ${max}.`);
    return fallback;
  }
  return parsed;
}

function isValidIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value);
}

function isValidHeaderName(value: string): boolean {
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const ipv4 = parseIpv4Octets(h);
  return Boolean(ipv4 && ipv4[0] === 127);
}

function isPrivateOrLinkLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  if (isLoopbackHost(h)) return false;

  if (h.startsWith('[') && h.endsWith(']')) {
    const v6 = h.slice(1, -1);
    if (v6 === '::1') return false;
    if (v6 === '::' || v6.startsWith('::ffff:')) return true;
    if (v6.startsWith('fc') || v6.startsWith('fd')) return true; // unique local
    if (/^fe[89ab]/.test(v6)) return true; // link-local
    if (v6.startsWith('ff')) return true; // multicast
    return false;
  }

  const ipv4 = parseIpv4Octets(h);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 10) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }

  if (h === 'metadata.google.internal' || h === 'metadata' || h.startsWith('metadata.')) {
    return true;
  }
  return false;
}

/**
 * HTTPS is required for live gateways. HTTP is allowed only for explicit loopback
 * endpoints (localhost / 127.x / ::1). Private, link-local, CGNAT, multicast, and
 * cloud-metadata IP literals are rejected.
 */
export function isValidSmsGatewayEndpointUrl(value: string): boolean {
  const trimmed = String(value || '').trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_URL_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host) return false;

  const loopback = isLoopbackHost(host);
  if (url.protocol === 'http:') {
    return loopback;
  }
  if (url.protocol !== 'https:') return false;
  if (isPrivateOrLinkLocalHost(host)) return false;
  return true;
}

function hasRiskyRegexPattern(body: string): boolean {
  // Backreferences can cause catastrophic backtracking/stateful matching.
  if (/\\[1-9]/.test(body)) return true;
  // Nested quantifiers such as (a+)+, (.*)*, (a{1,5})+.
  if (/\([^()]*[+*?{}][^()]*\)\s*[+*{]/.test(body)) return true;
  if (/\(([^()]*)\)\s*[+*{][^)]*[+*{]/.test(body)) return true;
  return false;
}

function validateMatcher(pattern: string, label: string, errors: string[]): void {
  if (!pattern) return;
  if (pattern.length > MAX_MATCHER_LENGTH) {
    errors.push(`${label} must be ${MAX_MATCHER_LENGTH} characters or fewer.`);
    return;
  }
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const lastSlash = pattern.lastIndexOf('/');
    const body = pattern.slice(1, lastSlash);
    const flags = pattern.slice(lastSlash + 1);
    try {
      // Validate user-supplied regex syntax at configuration time.
      new RegExp(body, flags);
    } catch {
      errors.push(`${label} contains an invalid regular expression.`);
      return;
    }
    if (hasRiskyRegexPattern(body)) {
      errors.push(`${label} contains a potentially unsafe regular expression (nested quantifiers/backreferences are not allowed).`);
    }
  }
}

export function validateSmsGatewayConfig(input: unknown): SmsGatewayValidationResult {
  const defaults = createDefaultSmsGatewayConfig();
  const raw = asRecord(input);
  if (!raw) {
    return {
      valid: false,
      errors: ['SMS gateway configuration must be an object.'],
      config: defaults,
    };
  }

  const errors: string[] = [];

  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }

  const methodRaw = raw.method;
  let method: SmsGatewayMethod = defaults.method;
  if (methodRaw === 'GET' || methodRaw === 'POST') {
    method = methodRaw;
  } else if (methodRaw !== undefined && methodRaw !== null && methodRaw !== '') {
    errors.push('HTTP method must be GET or POST.');
  }

  const authModeRaw = raw.authMode;
  let authMode: SmsGatewayAuthMode = defaults.authMode;
  if (authModeRaw === 'none' || authModeRaw === 'header' || authModeRaw === 'query') {
    authMode = authModeRaw;
  } else if (authModeRaw !== undefined && authModeRaw !== null && authModeRaw !== '') {
    errors.push('Authentication mode must be none, header, or query.');
  }

  const postFormatRaw = raw.postFormat;
  let postFormat: SmsGatewayPostFormat = defaults.postFormat;
  if (postFormatRaw === 'form' || postFormatRaw === 'json') {
    postFormat = postFormatRaw;
  } else if (postFormatRaw !== undefined && postFormatRaw !== null && postFormatRaw !== '') {
    errors.push('POST payload format must be form or json.');
  }

  const providerName = readTrimmedString(raw, 'providerName', defaults.providerName);
  if (providerName.length > 120) {
    errors.push('Provider name must be 120 characters or fewer.');
  }

  const endpointUrl = readTrimmedString(raw, 'endpointUrl', defaults.endpointUrl);
  if (endpointUrl.length > MAX_ENDPOINT_URL_LENGTH) {
    errors.push(`Endpoint URL must be ${MAX_ENDPOINT_URL_LENGTH} characters or fewer.`);
  }
  if (endpointUrl) {
    if (!isValidSmsGatewayEndpointUrl(endpointUrl)) {
      errors.push('Endpoint URL must be a valid HTTPS URL (HTTP is only allowed for localhost/loopback) and must not target private/link-local/metadata hosts.');
    }
  } else if (enabled) {
    errors.push('Endpoint URL is required when the live SMS gateway is enabled.');
  }

  const apiKeyRaw = readTrimmedString(raw, 'apiKey', defaults.apiKey);
  const apiKey = authMode === 'none' ? '' : apiKeyRaw;
  if (apiKey.length > MAX_API_KEY_LENGTH) {
    errors.push(`API key must be ${MAX_API_KEY_LENGTH} characters or fewer.`);
  }
  if (hasControlChars(apiKey)) {
    errors.push('API key contains invalid control characters.');
  }
  if (enabled && authMode !== 'none' && apiKey.length < MIN_LIVE_API_KEY_LENGTH) {
    errors.push(`API key must be at least ${MIN_LIVE_API_KEY_LENGTH} characters when live authentication is enabled.`);
  }
  const apiKeyHeader = readTrimmedString(raw, 'apiKeyHeader', defaults.apiKeyHeader);
  const apiKeyHeaderPrefix = readTrimmedString(raw, 'apiKeyHeaderPrefix', defaults.apiKeyHeaderPrefix);
  const apiKeyQueryParam = readTrimmedString(raw, 'apiKeyQueryParam', defaults.apiKeyQueryParam);
  const senderId = readTrimmedString(raw, 'senderId', defaults.senderId);
  if (senderId.length > 64 || hasControlChars(senderId)) {
    errors.push('Sender ID must be 64 characters or fewer with no control characters.');
  }
  if (apiKeyHeader.length > 128 || apiKeyHeaderPrefix.length > 64) {
    errors.push('API key header name/prefix is too long.');
  }

  const recipientParam = readTrimmedString(raw, 'recipientParam', defaults.recipientParam);
  const messageParam = readTrimmedString(raw, 'messageParam', defaults.messageParam);
  const senderParam = readTrimmedString(raw, 'senderParam', defaults.senderParam);
  const payloadTemplate = readRawString(raw, 'payloadTemplate', defaults.payloadTemplate).trim();
  if (payloadTemplate.length > MAX_PAYLOAD_TEMPLATE_LENGTH) {
    errors.push(`Payload template must be ${MAX_PAYLOAD_TEMPLATE_LENGTH} characters or fewer.`);
  }

  if (authMode === 'header') {
    if (enabled && !apiKey) errors.push('API key is required when authentication mode is header.');
    if (!apiKeyHeader || !isValidHeaderName(apiKeyHeader)) {
      errors.push('API key header name is invalid.');
    }
    if (hasControlChars(apiKeyHeaderPrefix)) {
      errors.push('API key header prefix contains invalid control characters.');
    }
  } else if (authMode === 'query') {
    if (enabled && !apiKey) errors.push('API key is required when authentication mode is query.');
    if (!apiKeyQueryParam || !isValidIdentifier(apiKeyQueryParam)) {
      errors.push('API key query parameter name is invalid.');
    }
  }

  if (payloadTemplate) {
    if (method !== 'POST') {
      errors.push('Payload template is only supported for POST requests.');
    }
    if (!payloadTemplate.includes('{{recipient}}') || !payloadTemplate.includes('{{message}}')) {
      errors.push('Payload template must include both {{recipient}} and {{message}} placeholders.');
    }
  } else {
    if (!recipientParam || !isValidIdentifier(recipientParam)) {
      errors.push('Recipient parameter name is invalid.');
    }
    if (!messageParam || !isValidIdentifier(messageParam)) {
      errors.push('Message parameter name is invalid.');
    }
    if (senderParam && !isValidIdentifier(senderParam)) {
      errors.push('Sender parameter name is invalid.');
    }
  }

  const successMatcher = readTrimmedString(raw, 'successMatcher', defaults.successMatcher);
  const failureMatcher = readTrimmedString(raw, 'failureMatcher', defaults.failureMatcher);
  validateMatcher(successMatcher, 'Success matcher', errors);
  validateMatcher(failureMatcher, 'Failure matcher', errors);

  const timeoutMs = parseIntegerInRange(
    raw,
    'timeoutMs',
    defaults.timeoutMs,
    MIN_SMS_TIMEOUT_MS,
    MAX_SMS_TIMEOUT_MS,
    'Timeout (ms)',
    errors
  );
  const maxAttempts = parseIntegerInRange(
    raw,
    'maxAttempts',
    defaults.maxAttempts,
    MIN_SMS_MAX_ATTEMPTS,
    MAX_SMS_MAX_ATTEMPTS,
    'Max attempts',
    errors
  );
  const retryBaseDelayMs = parseIntegerInRange(
    raw,
    'retryBaseDelayMs',
    defaults.retryBaseDelayMs,
    MIN_SMS_RETRY_BASE_DELAY_MS,
    MAX_SMS_RETRY_BASE_DELAY_MS,
    'Retry base delay (ms)',
    errors
  );

  const config: SmsGatewayConfig = {
    enabled,
    providerName,
    endpointUrl,
    method,
    authMode,
    apiKey,
    apiKeyHeader,
    apiKeyHeaderPrefix,
    apiKeyQueryParam,
    senderId,
    recipientParam,
    messageParam,
    senderParam,
    payloadTemplate,
    postFormat,
    successMatcher,
    failureMatcher,
    timeoutMs,
    maxAttempts,
    retryBaseDelayMs,
  };

  const updatedAt = readTrimmedString(raw, 'updatedAt', '');
  const updatedBy = readTrimmedString(raw, 'updatedBy', '');
  if (updatedAt) config.updatedAt = updatedAt;
  if (updatedBy) config.updatedBy = updatedBy;

  return { valid: errors.length === 0, errors, config };
}

/** Masks an API key/token for display. Never returns the full secret. */
export function maskSmsGatewaySecret(secret: string): string {
  const value = String(secret || '');
  if (!value) return '';
  if (value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

export type SmsGatewayConfigLoadState =
  | { status: 'unconfigured'; config: null }
  | { status: 'disabled'; config: SmsGatewayConfig }
  | { status: 'configured'; config: SmsGatewayConfig }
  | { status: 'forbidden'; config: null };

/**
 * Permission-aware load used by the queue worker.
 * - Authorized sessions (`institution:edit_settings`) get the full config.
 * - Other authenticated sessions only receive a non-secret status marker; if a live
 *   gateway is configured/enabled they get `forbidden` (never silently simulated).
 */
export async function loadSmsGatewayConfigState(): Promise<SmsGatewayConfigLoadState> {
  if (checkPermission('institution:edit_settings')) {
    try {
      const row = await DatabaseProvider.getProtectedSetting(SMS_GATEWAY_SETTINGS_KEY);
      if (!row) return { status: 'unconfigured', config: null };
      let stored: unknown;
      try {
        stored = JSON.parse(row.value);
      } catch {
        stored = null;
      }
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
        // Corrupt/invalid stored row: never silently fall back to simulated acceptance
        // if it may represent an enabled live provider.
        return {
          status: 'configured',
          config: { ...createDefaultSmsGatewayConfig(), enabled: true },
        };
      }
      const config = validateSmsGatewayConfig(stored).config;
      return config.enabled
        ? { status: 'configured', config }
        : { status: 'disabled', config };
    } catch {
      return { status: 'unconfigured', config: null };
    }
  }

  try {
    const status = await DatabaseProvider.getSmsGatewayStatus();
    if (status.exists && status.enabled) {
      return { status: 'forbidden', config: null };
    }
    return { status: 'unconfigured', config: null };
  } catch {
    return { status: 'unconfigured', config: null };
  }
}

export async function loadSmsGatewayConfig(): Promise<SmsGatewayConfig | null> {
  const state = await loadSmsGatewayConfigState();
  return state.config ?? null;
}

/**
 * Validates, permission-checks, and persists the institutional SMS gateway config.
 * Default-deny: requires the existing `institution:edit_settings` permission
 * (granted to super_admin/admin only).
 */
export async function saveSmsGatewayConfig(input: unknown): Promise<SmsGatewayConfig> {
  assertPermission('institution:edit_settings', 'Update SMS gateway settings');

  const { valid, errors, config } = validateSmsGatewayConfig(input);
  if (!valid) {
    throw new Error(errors.join(' '));
  }

  const auth = useAuthStore.getState();
  config.updatedAt = new Date().toISOString();
  config.updatedBy = auth.currentUser?.username || auth.activeRole || '';

  await DatabaseProvider.saveSettings(SMS_GATEWAY_SETTINGS_KEY, config);

  let endpointHost = '';
  try {
    endpointHost = config.endpointUrl ? new URL(config.endpointUrl).host : '';
  } catch {
    endpointHost = '';
  }

  recordAuditEvent({
    eventType: 'PRIVILEGED_ACTION_SETTINGS',
    action: 'UPDATE_SMS_GATEWAY_SETTINGS',
    status: 'SUCCESS',
    severity: 'MEDIUM',
    userId: auth.currentUser?.id,
    username: auth.currentUser?.username,
    role: auth.activeRole || undefined,
    details: {
      settingKey: SMS_GATEWAY_SETTINGS_KEY,
      enabled: config.enabled,
      providerName: config.providerName,
      endpointHost,
      method: config.method,
      authMode: config.authMode,
      apiKeyConfigured: Boolean(config.apiKey),
    },
  });

  return config;
}

function escapeJsonString(value: string): string {
  // JSON.stringify wraps in quotes; strip them to embed safely inside a JSON string token.
  return JSON.stringify(String(value)).slice(1, -1);
}

function buildRedactionVariants(secret: string): string[] {
  const trimmed = String(secret || '').trim();
  if (!trimmed) return [];
  const variants = new Set<string>();
  const addVariant = (value: string) => {
    if (value) {
      variants.add(value);
      const lowerHex = value.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerHex !== value) variants.add(lowerHex);
    }
  };
  addVariant(trimmed);
  try {
    addVariant(encodeURIComponent(trimmed));
  } catch {
    // ignore encoding failure
  }
  try {
    const params = new URLSearchParams();
    params.set('v', trimmed);
    const encoded = params.toString();
    if (encoded.startsWith('v=')) addVariant(encoded.slice(2));
  } catch {
    // ignore encoding failure
  }
  return Array.from(variants).sort((a, b) => b.length - a.length);
}

function sanitizeProviderText(text: string, secret: string): string {
  let out = String(text || '');
  // Redact raw and URL-encoded (query/form) variants regardless of secret length.
  for (const variant of buildRedactionVariants(secret)) {
    out = out.split(variant).join('[REDACTED]');
  }
  let cleaned = '';
  for (let i = 0; i < out.length; i++) {
    const code = out.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f)) {
      cleaned += ' ';
    } else {
      cleaned += out[i];
    }
  }
  return cleaned.trim();
}

async function readResponseTextCapped(
  response: Response,
  maxBytes: number = MAX_SMS_RESPONSE_BYTES
): Promise<string> {
  const responseBody = (response as Response & { body?: ReadableStream<Uint8Array> | null }).body;
  if (responseBody && typeof responseBody.getReader === 'function') {
    const reader = responseBody.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const remaining = maxBytes - total;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength > remaining) break;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  return String(text || '').slice(0, maxBytes);
}

function matchesResponsePattern(body: string, pattern: string): boolean {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/');
    const regexBody = trimmed.slice(1, lastSlash);
    const flags = trimmed.slice(lastSlash + 1);
    try {
      return new RegExp(regexBody, flags).test(body);
    } catch {
      // Invalid stored regex: fall through to literal substring matching
    }
  }
  return body.includes(trimmed);
}

export interface HttpSmsGatewayRequest {
  requestUrl: string;
  init: RequestInit;
}

/**
 * Builds a generic HTTP bulk-SMS request suitable for Bangladeshi HTTP gateways.
 * Supports GET query params, POST form-urlencoded, POST JSON, custom payload
 * templates, header/query API-key auth, and sender ID.
 */
export function buildHttpSmsGatewayRequest(
  config: SmsGatewayConfig,
  message: Pick<MessageQueueRecord, 'contactNumber' | 'messageText'>
): HttpSmsGatewayRequest {
  const method: SmsGatewayMethod = config.method === 'POST' ? 'POST' : 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
  };
  const recipient = message.contactNumber;
  const text = message.messageText;
  const sender = config.senderId || '';
  const apiKey = config.apiKey || '';

  if (config.authMode === 'header' && apiKey) {
    const headerName = config.apiKeyHeader || 'Authorization';
    const prefix = (config.apiKeyHeaderPrefix || '').trim();
    headers[headerName] = prefix ? `${prefix} ${apiKey}` : apiKey;
  }

  const url = new URL(config.endpointUrl);
  if (config.authMode === 'query' && apiKey) {
    url.searchParams.set(config.apiKeyQueryParam || 'api_key', apiKey);
  }

  if (method === 'GET') {
    url.searchParams.set(config.recipientParam || 'number', recipient);
    url.searchParams.set(config.messageParam || 'message', text);
    if (config.senderParam && sender) {
      url.searchParams.set(config.senderParam, sender);
    }
    return {
      requestUrl: url.toString(),
      init: { method, headers, redirect: 'error' },
    };
  }

  let body: string;
  if (config.payloadTemplate) {
    const template = config.payloadTemplate;
    if (config.postFormat === 'json') {
      body = template
        .replace(/\{\{recipient\}\}/g, escapeJsonString(recipient))
        .replace(/\{\{message\}\}/g, escapeJsonString(text))
        .replace(/\{\{sender\}\}/g, escapeJsonString(sender))
        .replace(/\{\{apiKey\}\}/g, escapeJsonString(apiKey));
      headers['Content-Type'] = 'application/json';
    } else {
      body = template
        .replace(/\{\{recipient\}\}/g, encodeURIComponent(recipient))
        .replace(/\{\{message\}\}/g, encodeURIComponent(text))
        .replace(/\{\{sender\}\}/g, encodeURIComponent(sender))
        .replace(/\{\{apiKey\}\}/g, encodeURIComponent(apiKey));
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  } else if (config.postFormat === 'json') {
    const payload: Record<string, string> = {
      [config.recipientParam || 'number']: recipient,
      [config.messageParam || 'message']: text,
    };
    if (config.senderParam && sender) {
      payload[config.senderParam] = sender;
    }
    body = JSON.stringify(payload);
    headers['Content-Type'] = 'application/json';
  } else {
    const params = new URLSearchParams();
    params.set(config.recipientParam || 'number', recipient);
    params.set(config.messageParam || 'message', text);
    if (config.senderParam && sender) {
      params.set(config.senderParam, sender);
    }
    body = params.toString();
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }

  return {
    requestUrl: url.toString(),
    init: { method, headers, body, redirect: 'error' },
  };
}

interface DesktopSmsRelayResult {
  status?: MessageQueueRecord['status'];
  providerResponse?: string;
  retryable?: boolean;
  error?: string;
}

interface DesktopSmsRelayResponse {
  success?: boolean;
  error?: string;
  result?: DesktopSmsRelayResult;
  status?: MessageQueueRecord['status'];
  providerResponse?: string;
  retryable?: boolean;
}

interface DesktopSmsBridge {
  send(
    token: string,
    message: { contactNumber: string; messageText: string }
  ): Promise<DesktopSmsRelayResponse>;
}

function getDesktopSmsBridge(): DesktopSmsBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { desktopApi?: { sms?: DesktopSmsBridge } }).desktopApi?.sms;
  if (bridge && typeof bridge.send === 'function') return bridge;
  return null;
}

/**
 * Live HTTP SMS gateway adapter using built-in `fetch` only (no extra dependencies).
 * Network errors/timeouts return `retryable: true`; HTTP/provider rejections are terminal `failed`.
 */
export class HttpSmsGatewayAdapter implements MessagingProvider {
  private readonly config: SmsGatewayConfig;

  constructor(config: SmsGatewayConfig) {
    this.config = config;
  }

  async sendMessage(message: MessageQueueRecord): Promise<MessagingSendResult> {
    const desktopBridge = getDesktopSmsBridge();
    if (desktopBridge) {
      return this.sendViaDesktopIpc(desktopBridge, message);
    }

    const { requestUrl, init } = buildHttpSmsGatewayRequest(this.config, message);
    const timeoutMs = this.config.timeoutMs || DEFAULT_SMS_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(requestUrl, { ...init, signal: controller.signal });
      let rawBody = '';
      try {
        rawBody = await readResponseTextCapped(response);
      } catch {
        rawBody = '';
      }
      const safeBody = sanitizeProviderText(rawBody, this.config.apiKey);
      const responseSummary = safeBody
        ? safeBody.slice(0, MAX_PROVIDER_RESPONSE_LENGTH)
        : `HTTP ${response.status}`;

      if (!response.ok) {
        const detail = safeBody ? `: ${safeBody.slice(0, 300)}` : '';
        const failureSummary = `HTTP ${response.status}${detail}`.slice(0, MAX_PROVIDER_RESPONSE_LENGTH);
        return {
          status: 'failed',
          providerResponse: failureSummary,
          retryable: false,
          error: `SMS gateway rejected request (HTTP ${response.status}${detail})`,
        };
      }

      if (this.config.failureMatcher && matchesResponsePattern(rawBody, this.config.failureMatcher)) {
        return {
          status: 'failed',
          providerResponse: responseSummary,
          retryable: false,
          error: 'SMS gateway reported a failure in its response.',
        };
      }

      if (this.config.successMatcher && !matchesResponsePattern(rawBody, this.config.successMatcher)) {
        return {
          status: 'failed',
          providerResponse: responseSummary,
          retryable: false,
          error: 'SMS gateway response did not match the configured success matcher.',
        };
      }

      return {
        status: 'provider-accepted',
        providerResponse: responseSummary,
      };
    } catch (err) {
      const isAbort =
        (err instanceof Error && err.name === 'AbortError') ||
        (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError');
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = sanitizeProviderText(rawMessage, this.config.apiKey) || 'Unknown network error';
      const browserHint =
        typeof window !== 'undefined'
          ? ' If this gateway does not allow browser cross-origin (CORS) requests, enable CORS on the gateway or use the Biddalok Desktop App.'
          : '';
      return {
        status: 'failed',
        retryable: true,
        error: isAbort
          ? `SMS gateway request timed out after ${timeoutMs} ms.`
          : `Network error: ${safeMessage}.${browserHint}`,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async sendViaDesktopIpc(
    bridge: DesktopSmsBridge,
    message: MessageQueueRecord
  ): Promise<MessagingSendResult> {
    const token =
      typeof localStorage !== 'undefined' ? localStorage.getItem('sessionToken') || '' : '';
    try {
      const response = await bridge.send(token, {
        contactNumber: message.contactNumber,
        messageText: message.messageText,
      });
      if (!response || response.success === false) {
        const err = sanitizeProviderText(
          response?.error || 'Desktop SMS relay failed.',
          this.config.apiKey
        );
        return {
          status: 'failed',
          retryable: false,
          error: err || 'Desktop SMS relay failed.',
        };
      }
      const payload: DesktopSmsRelayResult = response.result || response;
      const rawStatus = payload.status;
      const status: MessageQueueRecord['status'] =
        rawStatus === 'provider-accepted' || rawStatus === 'delivered' || rawStatus === 'failed'
          ? rawStatus
          : 'failed';
      return {
        status,
        providerResponse: payload.providerResponse
          ? sanitizeProviderText(payload.providerResponse, this.config.apiKey).slice(
              0,
              MAX_PROVIDER_RESPONSE_LENGTH
            )
          : undefined,
        retryable: Boolean(payload.retryable),
        error: payload.error
          ? sanitizeProviderText(payload.error, this.config.apiKey)
          : status === 'failed'
            ? 'Desktop SMS relay reported failure.'
            : undefined,
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        status: 'failed',
        retryable: true,
        error: `Desktop SMS relay error: ${sanitizeProviderText(rawMessage, this.config.apiKey) || 'Unknown error'}`,
      };
    }
  }
}

export function computeSmsRetryDelayMs(attempt: number, baseDelayMs: number): number {
  const safeBase = Math.max(MIN_SMS_RETRY_BASE_DELAY_MS, Number(baseDelayMs) || DEFAULT_SMS_RETRY_BASE_DELAY_MS);
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(safeBase * Math.pow(2, exponent), MAX_SMS_RETRY_DELAY_MS);
}

function canCurrentSessionSendLiveSms(): boolean {
  return checkPermission('communication:send_sms');
}

type ResolvedProvider =
  | { mode: 'simulated'; provider: MessagingProvider }
  | { mode: 'live'; provider: MessagingProvider; config: SmsGatewayConfig }
  | { mode: 'invalid'; provider: null; errors: string[] }
  | { mode: 'forbidden'; provider: null; reason: string };

function resolveMessagingProvider(state: SmsGatewayConfigLoadState): ResolvedProvider {
  if (state.status === 'forbidden') {
    return {
      mode: 'forbidden',
      provider: null,
      reason:
        'Live SMS gateway is configured, but this session is not permitted to access SMS gateway settings (institution:edit_settings required). Message remains queued.',
    };
  }
  const config = state.config;
  if (!config || state.status === 'unconfigured' || state.status === 'disabled') {
    return { mode: 'simulated', provider: activeMessagingProvider };
  }
  const validation = validateSmsGatewayConfig(config);
  if (!validation.valid) {
    return { mode: 'invalid', provider: null, errors: validation.errors };
  }
  if (!validation.config.enabled) {
    return { mode: 'simulated', provider: activeMessagingProvider };
  }
  return {
    mode: 'live',
    provider: new HttpSmsGatewayAdapter(validation.config),
    config: validation.config,
  };
}

export async function enqueueMessage(
  recipientId: string,
  contactNumber: string,
  messageText: string,
  templateId?: string
): Promise<MessageQueueRecord> {
  const newRecord: MessageQueueRecord = {
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    recipientId,
    contactNumber,
    messageText,
    templateId,
    status: 'queued',
    attempts: 0,
    createdAt: new Date().toISOString(),
  };

  await db.messageQueue.put(newRecord);
  return newRecord;
}

async function markQueuedMessagesError(errorText: string): Promise<number> {
  let updated = 0;
  await db.transaction('rw', db.messageQueue, async () => {
    const queued = await db.messageQueue.where('status').equals('queued').toArray();
    const updatedAt = new Date().toISOString();
    for (const msg of queued) {
      if (msg.lastError === errorText) continue;
      const count = await db.messageQueue
        .where('id')
        .equals(msg.id)
        .and((candidate) => candidate.status === 'queued')
        .modify({ lastError: errorText, updatedAt });
      updated += count;
    }
  });
  return updated;
}

/**
 * Reclaims `submitted` records left behind by a crashed/closed renderer after the
 * lease window expires, so they can be retried or terminally failed with bound attempts.
 */
export async function reclaimStaleSubmittedMessages(nowMs: number = Date.now()): Promise<number> {
  const cutoff = nowMs - STALE_SUBMITTED_LEASE_MS;
  let reclaimed = 0;
  await db.transaction('rw', db.messageQueue, async () => {
    const submitted = await db.messageQueue.where('status').equals('submitted').toArray();
    for (const msg of submitted) {
      const lastTimestamp = Date.parse(msg.lastAttemptAt || msg.updatedAt || msg.createdAt || '');
      if (!Number.isFinite(lastTimestamp) || lastTimestamp > cutoff) continue;
      const previousAttempts = typeof msg.attempts === 'number' ? msg.attempts : 0;
      const nextAttempts = previousAttempts + 1;
      const exhausted = nextAttempts >= MAX_SMS_MAX_ATTEMPTS;
      const updatedAt = new Date(nowMs).toISOString();
      const count = await db.messageQueue
        .where('id')
        .equals(msg.id)
        .and((candidate) => candidate.status === 'submitted')
        .modify({
          attempts: nextAttempts,
          status: exhausted ? 'failed' : 'queued',
          nextRetryAt: undefined,
          lastError: exhausted
            ? 'Message exceeded maximum attempts after stale submission recovery.'
            : 'Recovered stale submitted message after worker timeout.',
          updatedAt,
        });
      reclaimed += count;
    }
  });
  return reclaimed;
}

/**
 * Atomically claims due `queued` records (`queued` -> `submitted`) inside a Dexie
 * transaction so concurrent tabs/workers cannot double-submit the same message.
 */
export async function claimDueQueuedMessages(
  nowMs: number = Date.now()
): Promise<MessageQueueRecord[]> {
  const claimed: MessageQueueRecord[] = [];
  await db.transaction('rw', db.messageQueue, async () => {
    const queued = await db.messageQueue.where('status').equals('queued').toArray();
    const claimedAtIso = new Date(nowMs).toISOString();
    for (const msg of queued) {
      if (msg.nextRetryAt) {
        const retryAt = Date.parse(msg.nextRetryAt);
        if (Number.isFinite(retryAt) && retryAt > nowMs) continue;
      }
      const updatedCount = await db.messageQueue
        .where('id')
        .equals(msg.id)
        .and((candidate) => candidate.status === 'queued')
        .modify({
          status: 'submitted',
          lastAttemptAt: claimedAtIso,
          updatedAt: claimedAtIso,
          lastError: undefined,
        });
      if (updatedCount > 0) {
        const record = await db.messageQueue.get(msg.id);
        if (record) claimed.push(record);
      }
    }
  });
  return claimed;
}

let activeProcessing: Promise<ProcessMessageQueueResult> | null = null;

async function runProcessMessageQueue(): Promise<ProcessMessageQueueResult> {
  const result: ProcessMessageQueueResult = {
    processed: 0,
    accepted: 0,
    failed: 0,
    retried: 0,
    skipped: 0,
  };

  const now = Date.now();
  await reclaimStaleSubmittedMessages(now);

  const queuedMessages = await db.messageQueue.where('status').equals('queued').toArray();
  if (queuedMessages.length === 0) return result;

  // Offline-first: never attempt network or simulation while the device is offline.
  // Records stay queued and will be picked up on the next online processing pass.
  if (!getIsOnline()) {
    await markQueuedMessagesError('Device is offline; message remains queued for retry.');
    result.skipped = queuedMessages.length;
    return result;
  }

  const loadState = await loadSmsGatewayConfigState();
  const resolved = resolveMessagingProvider(loadState);

  if (resolved.mode === 'invalid') {
    const configError = `SMS gateway configuration is invalid: ${resolved.errors.join(' ')}`;
    await markQueuedMessagesError(configError);
    result.skipped = queuedMessages.length;
    return result;
  }

  if (resolved.mode === 'forbidden') {
    await markQueuedMessagesError(resolved.reason);
    result.skipped = queuedMessages.length;
    return result;
  }

  if (resolved.mode === 'live' && !canCurrentSessionSendLiveSms()) {
    await markQueuedMessagesError(
      'Permission denied: live SMS sending requires the communication:send_sms permission. Message remains queued.'
    );
    result.skipped = queuedMessages.length;
    return result;
  }

  const maxAttempts =
    resolved.mode === 'live' ? resolved.config.maxAttempts : DEFAULT_SMS_MAX_ATTEMPTS;
  const retryBaseDelayMs =
    resolved.mode === 'live' ? resolved.config.retryBaseDelayMs : DEFAULT_SMS_RETRY_BASE_DELAY_MS;

  const claimedMessages = await claimDueQueuedMessages(now);
  result.skipped += queuedMessages.length - claimedMessages.length;

  for (const msg of claimedMessages) {
    result.processed++;

    let sendResult: MessagingSendResult;
    try {
      sendResult = await resolved.provider.sendMessage(msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown messaging error';
      sendResult = {
        status: 'failed',
        retryable: false,
        error: `Messaging adapter error: ${message}`,
      };
    }

    const previousAttempts = typeof msg.attempts === 'number' ? msg.attempts : 0;
    msg.attempts = previousAttempts + 1;
    msg.updatedAt = new Date().toISOString();

    if (sendResult.status === 'failed' && sendResult.retryable) {
      msg.lastError = sendResult.error || 'Temporary SMS gateway error.';
      if (sendResult.providerResponse) {
        msg.providerResponse = sendResult.providerResponse;
      }
      if (msg.attempts >= maxAttempts) {
        msg.status = 'failed';
        msg.nextRetryAt = undefined;
        if (!msg.providerResponse) {
          msg.providerResponse = msg.lastError;
        }
        result.failed++;
      } else {
        msg.status = 'queued';
        const delayMs = computeSmsRetryDelayMs(msg.attempts, retryBaseDelayMs);
        msg.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        result.retried++;
      }
    } else if (sendResult.status === 'failed') {
      msg.status = 'failed';
      msg.nextRetryAt = undefined;
      msg.lastError = sendResult.error || sendResult.providerResponse || 'SMS provider rejected the message.';
      msg.providerResponse = sendResult.providerResponse ?? msg.lastError;
      result.failed++;
    } else {
      msg.status = sendResult.status;
      msg.nextRetryAt = undefined;
      msg.lastError = undefined;
      msg.providerResponse = sendResult.providerResponse;
      result.accepted++;
    }

    await db.messageQueue.put(msg);
  }

  return result;
}

/**
 * Processes the durable offline message queue.
 *
 * - Uses the configured live HTTP gateway only when explicitly enabled and valid.
 * - Otherwise uses the simulated `TestMessagingAdapter` (no network traffic).
 * - Prevents overlapping concurrent runs to avoid duplicate provider submissions.
 * - Bounded retries with exponential backoff; offline records stay queued.
 */
export async function processMessageQueue(): Promise<ProcessMessageQueueResult> {
  if (activeProcessing) {
    return activeProcessing;
  }
  activeProcessing = runProcessMessageQueue().finally(() => {
    activeProcessing = null;
  });
  return activeProcessing;
}
