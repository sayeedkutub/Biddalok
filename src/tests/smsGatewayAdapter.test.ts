import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../db/database';
import { useAuthStore } from '../store/useAuthStore';
import { setSecurityBypassForTesting } from '../security/guard';
import {
  SMS_GATEWAY_SETTINGS_KEY,
  STALE_SUBMITTED_LEASE_MS,
  HttpSmsGatewayAdapter,
  buildHttpSmsGatewayRequest,
  claimDueQueuedMessages,
  computeSmsRetryDelayMs,
  createDefaultSmsGatewayConfig,
  enqueueMessage,
  loadSmsGatewayConfig,
  loadSmsGatewayConfigState,
  maskSmsGatewaySecret,
  processMessageQueue,
  reclaimStaleSubmittedMessages,
  saveSmsGatewayConfig,
  validateSmsGatewayConfig,
} from '../services/messagingAdapter';
import { executeCommand } from '../store/commandBridge';
import type { MessageQueueRecord, SmsGatewayConfig } from '../types';

function setRoleSession(
  role: 'super_admin' | 'admin' | 'teacher' = 'admin',
  allowedModules?: string[]
) {
  useAuthStore.setState({
    isAuthenticated: true,
    activeRole: role,
    currentUser: {
      id: `usr_${role}_001`,
      username: `syn_${role}`,
      name: `Synthetic ${role}`,
      role,
      isActive: true,
      ...(allowedModules ? { allowedModules } : {}),
    } as any,
    sessionExpiresAt: Date.now() + 3600_000,
  });
}

function setOnline(online: boolean) {
  vi.stubGlobal('navigator', { onLine: online });
}

function mockFetchResponse(body: string, status = 200, statusText = 'OK') {
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => body,
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function liveConfig(overrides: Partial<SmsGatewayConfig> = {}): SmsGatewayConfig {
  return {
    ...createDefaultSmsGatewayConfig(),
    enabled: true,
    providerName: 'Synthetic Test Gateway',
    endpointUrl: 'https://sms.example.test/api/send',
    method: 'POST',
    authMode: 'header',
    apiKey: 'test-secret-key-9876',
    apiKeyHeader: 'Authorization',
    apiKeyHeaderPrefix: 'Bearer',
    senderId: 'BIDDALOK',
    recipientParam: 'to',
    messageParam: 'message',
    senderParam: 'sender',
    postFormat: 'form',
    successMatcher: '',
    failureMatcher: '',
    maxAttempts: 2,
    retryBaseDelayMs: 1000,
    timeoutMs: 5000,
    ...overrides,
  };
}

function sampleMessage(overrides: Partial<MessageQueueRecord> = {}): MessageQueueRecord {
  return {
    id: 'msg_test_1',
    recipientId: 'stu_test_1',
    contactNumber: '+8801712345678',
    messageText: 'Dear Guardian, please attend the meeting.',
    status: 'queued',
    attempts: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Institutional SMS Gateway Adapter (Phase 2)', () => {
  beforeEach(async () => {
    setSecurityBypassForTesting(false);
    await db.messageQueue.clear();
    await db.systemSettings.clear();
    setRoleSession('admin');
    setOnline(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('Configuration validation & masking', () => {
    it('defaults to disabled simulated mode with no hardcoded credentials', () => {
      const defaults = createDefaultSmsGatewayConfig();
      expect(defaults.enabled).toBe(false);
      expect(defaults.apiKey).toBe('');
      expect(defaults.endpointUrl).toBe('');

      const result = validateSmsGatewayConfig({});
      expect(result.valid).toBe(true);
      expect(result.config.enabled).toBe(false);
      expect(result.config.apiKey).toBe('');
    });

    it('requires a valid HTTPS endpoint (allowing localhost HTTP only) when enabled', () => {
      const missing = validateSmsGatewayConfig({ enabled: true });
      expect(missing.valid).toBe(false);
      expect(missing.errors.join(' ')).toMatch(/Endpoint URL is required/i);

      const insecure = validateSmsGatewayConfig(
        liveConfig({ endpointUrl: 'http://sms.example.test/api/send' })
      );
      expect(insecure.valid).toBe(false);
      expect(insecure.errors.join(' ')).toMatch(/HTTPS URL/i);

      const remote = validateSmsGatewayConfig(liveConfig());
      expect(remote.valid).toBe(true);

      const localhost = validateSmsGatewayConfig(
        liveConfig({ endpointUrl: 'http://localhost:8080/send' })
      );
      expect(localhost.valid).toBe(true);

      const loopback = validateSmsGatewayConfig(
        liveConfig({ endpointUrl: 'http://127.0.0.1:8080/send' })
      );
      expect(loopback.valid).toBe(true);
    });

    it('rejects invalid methods, auth modes, missing keys, bad matchers and out-of-range retry settings', () => {
      expect(validateSmsGatewayConfig({ ...liveConfig(), method: 'PUT' }).valid).toBe(false);
      expect(validateSmsGatewayConfig({ ...liveConfig(), authMode: 'bogus' }).valid).toBe(false);
      expect(validateSmsGatewayConfig({ ...liveConfig(), postFormat: 'xml' }).valid).toBe(false);

      const headerNoKey = validateSmsGatewayConfig(liveConfig({ apiKey: '', authMode: 'header' }));
      expect(headerNoKey.valid).toBe(false);
      expect(headerNoKey.errors.join(' ')).toMatch(/API key is required/i);

      const queryNoKey = validateSmsGatewayConfig(liveConfig({ apiKey: '', authMode: 'query' }));
      expect(queryNoKey.valid).toBe(false);

      const badRegex = validateSmsGatewayConfig(liveConfig({ successMatcher: '/[/' }));
      expect(badRegex.valid).toBe(false);
      expect(badRegex.errors.join(' ')).toMatch(/invalid regular expression/i);

      expect(validateSmsGatewayConfig(liveConfig({ maxAttempts: 0 })).valid).toBe(false);
      expect(validateSmsGatewayConfig(liveConfig({ maxAttempts: 11 })).valid).toBe(false);
      expect(validateSmsGatewayConfig(liveConfig({ timeoutMs: 100 })).valid).toBe(false);
      expect(validateSmsGatewayConfig(liveConfig({ retryBaseDelayMs: 10 })).valid).toBe(false);

      const templateOnGet = validateSmsGatewayConfig(
        liveConfig({ method: 'GET', payloadTemplate: '{{recipient}} {{message}}' })
      );
      expect(templateOnGet.valid).toBe(false);

      const incompleteTemplate = validateSmsGatewayConfig(
        liveConfig({ payloadTemplate: '{"to":"{{recipient}}"}' })
      );
      expect(incompleteTemplate.valid).toBe(false);
      expect(incompleteTemplate.errors.join(' ')).toMatch(/\{\{message\}\}/);
    });

    it('masks API keys for safe display without returning the full secret', () => {
      const secret = 'synthetic-api-key-1234';
      const masked = maskSmsGatewaySecret(secret);
      expect(masked).toBe('****1234');
      expect(masked).not.toContain(secret);
      expect(maskSmsGatewaySecret('abc')).toBe('****');
      expect(maskSmsGatewaySecret('')).toBe('');
    });

    it('builds JSON payload templates with safely escaped message content', () => {
      const config = liveConfig({
        postFormat: 'json',
        payloadTemplate: '{"to":"{{recipient}}","message":"{{message}}","sender":"{{sender}}","key":"{{apiKey}}"}',
      });
      const { requestUrl, init } = buildHttpSmsGatewayRequest(
        config,
        { contactNumber: '+8801712345678', messageText: 'Line "one"\nLine two' }
      );
      expect(requestUrl).toBe('https://sms.example.test/api/send');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
      const parsed = JSON.parse(String(init.body));
      expect(parsed.to).toBe('+8801712345678');
      expect(parsed.message).toBe('Line "one"\nLine two');
      expect(parsed.sender).toBe('BIDDALOK');
      expect(parsed.key).toBe('test-secret-key-9876');
    });

    it('computes bounded exponential backoff delays', () => {
      expect(computeSmsRetryDelayMs(1, 1000)).toBe(1000);
      expect(computeSmsRetryDelayMs(2, 1000)).toBe(2000);
      expect(computeSmsRetryDelayMs(3, 1000)).toBe(4000);
      expect(computeSmsRetryDelayMs(50, 3_600_000)).toBe(3_600_000);
    });

    it('rejects private/link-local/metadata endpoints while allowing public HTTPS and loopback', () => {
      for (const blocked of [
        'https://192.168.1.10/send',
        'https://10.0.0.5/send',
        'https://172.16.0.5/send',
        'https://169.254.169.254/latest/meta-data',
        'https://100.64.0.1/send',
        'https://[fe80::1]/send',
        'https://metadata.google.internal/computeMetadata',
        'http://192.168.1.10/send',
      ]) {
        expect(validateSmsGatewayConfig(liveConfig({ endpointUrl: blocked })).valid).toBe(false);
      }
      expect(validateSmsGatewayConfig(liveConfig({ endpointUrl: 'https://8.8.8.8/send' })).valid).toBe(true);
      expect(validateSmsGatewayConfig(liveConfig({ endpointUrl: 'https://localhost:8443/send' })).valid).toBe(true);
      expect(validateSmsGatewayConfig(liveConfig({ endpointUrl: 'http://127.0.0.1:8080/send' })).valid).toBe(true);
    });

    it('enforces live API key min/max lengths, safe regex matchers, and clears apiKey when authMode is none', () => {
      const shortKey = validateSmsGatewayConfig(liveConfig({ apiKey: 'short' }));
      expect(shortKey.valid).toBe(false);
      expect(shortKey.errors.join(' ')).toMatch(/at least 8 characters/i);

      const longKey = validateSmsGatewayConfig(liveConfig({ apiKey: 'k'.repeat(1025) }));
      expect(longKey.valid).toBe(false);

      const riskyRegex = validateSmsGatewayConfig(liveConfig({ successMatcher: '/(a+)+$/' }));
      expect(riskyRegex.valid).toBe(false);
      expect(riskyRegex.errors.join(' ')).toMatch(/unsafe regular expression/i);

      const backref = validateSmsGatewayConfig(liveConfig({ failureMatcher: '/(a)\\1/' }));
      expect(backref.valid).toBe(false);

      const noAuth = validateSmsGatewayConfig(
        liveConfig({ enabled: true, authMode: 'none', apiKey: 'should-be-cleared' })
      );
      expect(noAuth.valid).toBe(true);
      expect(noAuth.config.apiKey).toBe('');

      const hugeTemplate = validateSmsGatewayConfig(
        liveConfig({ postFormat: 'json', payloadTemplate: '{{recipient}}{{message}}' + 'x'.repeat(5000) })
      );
      expect(hugeTemplate.valid).toBe(false);
    });
  });

  describe('Offline-first default behavior', () => {
    it('does not make any network request or send live SMS when unconfigured', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Hello');
      await processMessageQueue();

      expect(fetchMock).not.toHaveBeenCalled();
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('provider-accepted');
      expect(stored?.providerResponse).toBe('SIMULATED_SUCCESS_ID_12345');
      expect(await db.systemSettings.get(SMS_GATEWAY_SETTINGS_KEY)).toBeUndefined();
    });

    it('keeps using the simulated adapter when a saved provider is explicitly disabled', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await saveSmsGatewayConfig(liveConfig({ enabled: false }));
      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Hello');
      await processMessageQueue();

      expect(fetchMock).not.toHaveBeenCalled();
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('provider-accepted');
      expect(stored?.providerResponse).toBe('SIMULATED_SUCCESS_ID_12345');
    });

    it('leaves messages queued with a last error when the device is offline', async () => {
      await saveSmsGatewayConfig(liveConfig());
      setOnline(false);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Offline message');
      const result = await processMessageQueue();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.skipped).toBe(1);
      expect(result.processed).toBe(0);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('queued');
      expect(stored?.lastError).toMatch(/offline/i);
      expect(stored?.attempts ?? 0).toBe(0);
      expect(stored?.nextRetryAt).toBeUndefined();
    });

    it('skips live sending when stored live config is invalid instead of falling back to simulated acceptance', async () => {
      await db.systemSettings.put({
        key: SMS_GATEWAY_SETTINGS_KEY,
        value: JSON.stringify({ ...liveConfig(), endpointUrl: 'http://insecure.example.test/send' }),
        updatedAt: new Date().toISOString(),
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Invalid config test');
      const result = await processMessageQueue();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.skipped).toBe(1);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('queued');
      expect(stored?.lastError).toMatch(/configuration is invalid/i);
    });
  });

  describe('Live HTTP gateway sending & delivery status tracking', () => {
    it('sends via configured POST header-authenticated gateway and stores provider response', async () => {
      await saveSmsGatewayConfig(liveConfig());
      const fetchMock = mockFetchResponse('OK', 200);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Hello guardian & student');
      const result = await processMessageQueue();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://sms.example.test/api/send');
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('error');
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer test-secret-key-9876');
      expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      const bodyParams = new URLSearchParams(String(init.body));
      expect(bodyParams.get('to')).toBe('+8801712345678');
      expect(bodyParams.get('message')).toBe('Hello guardian & student');
      expect(bodyParams.get('sender')).toBe('BIDDALOK');

      expect(result.accepted).toBe(1);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('provider-accepted');
      expect(stored?.providerResponse).toBe('OK');
      expect(stored?.attempts).toBe(1);
      expect(stored?.lastAttemptAt).toBeTruthy();
      expect(stored?.updatedAt).toBeTruthy();
      expect(stored?.lastError).toBeUndefined();
      expect(stored?.nextRetryAt).toBeUndefined();

      const savedConfig = await loadSmsGatewayConfig();
      expect(savedConfig?.enabled).toBe(true);
      expect(savedConfig?.apiKey).toBe('test-secret-key-9876');
    });

    it('sends via GET query-parameter authenticated gateway with configured parameter names', async () => {
      await saveSmsGatewayConfig(
        liveConfig({
          method: 'GET',
          authMode: 'query',
          apiKeyQueryParam: 'api_key',
          endpointUrl: 'https://sms.example.test/send?existing=1',
          recipientParam: 'number',
          messageParam: 'msg',
          senderParam: 'senderid',
          senderId: 'SCHOOL',
          successMatcher: '202',
        })
      );
      const fetchMock = mockFetchResponse('202', 200);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'GET message');
      const result = await processMessageQueue();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('https://sms.example.test/send');
      expect(parsed.searchParams.get('existing')).toBe('1');
      expect(parsed.searchParams.get('api_key')).toBe('test-secret-key-9876');
      expect(parsed.searchParams.get('number')).toBe('+8801712345678');
      expect(parsed.searchParams.get('msg')).toBe('GET message');
      expect(parsed.searchParams.get('senderid')).toBe('SCHOOL');
      expect(init.method).toBe('GET');

      expect(result.accepted).toBe(1);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('provider-accepted');
      expect(stored?.providerResponse).toBe('202');
    });

    it('marks provider HTTP error responses as failed and redacts API keys from stored responses', async () => {
      await saveSmsGatewayConfig(liveConfig());
      const fetchMock = mockFetchResponse('Invalid key test-secret-key-9876', 401, 'Unauthorized');

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Error test');
      const result = await processMessageQueue();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.failed).toBe(1);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('failed');
      expect(stored?.providerResponse).toContain('HTTP 401');
      expect(stored?.providerResponse).not.toContain('test-secret-key-9876');
      expect(stored?.providerResponse).toContain('[REDACTED]');
      expect(stored?.lastError).toMatch(/HTTP 401/);
      expect(stored?.nextRetryAt).toBeUndefined();
      expect(stored?.attempts).toBe(1);
    });

    it('fails messages when success/failure matchers do not accept the provider response', async () => {
      const config = liveConfig({ successMatcher: '202' });
      mockFetchResponse('ERROR_LOW_BALANCE', 200);
      const adapter = new HttpSmsGatewayAdapter(config);

      const successMismatch = await adapter.sendMessage(sampleMessage({ id: 'm_matcher_1' }));
      expect(successMismatch.status).toBe('failed');
      expect(successMismatch.retryable).toBe(false);
      expect(successMismatch.error).toMatch(/success matcher/i);

      const failureConfig = liveConfig({ failureMatcher: '/fail|error/i' });
      mockFetchResponse('ERROR_LOW_BALANCE', 200);
      const failureAdapter = new HttpSmsGatewayAdapter(failureConfig);
      const failureMatch = await failureAdapter.sendMessage(sampleMessage({ id: 'm_matcher_2' }));
      expect(failureMatch.status).toBe('failed');
      expect(failureMatch.error).toMatch(/failure in its response/i);
    });

    it('retries network failures with bounded attempts and exponential backoff, then marks failed', async () => {
      await saveSmsGatewayConfig(liveConfig({ maxAttempts: 2, retryBaseDelayMs: 1000 }));
      const fetchMock = vi.fn(async () => {
        throw new Error('Failed to fetch');
      });
      vi.stubGlobal('fetch', fetchMock);

      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Network failure test');

      const first = await processMessageQueue();
      expect(first.retried).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      let stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('queued');
      expect(stored?.attempts).toBe(1);
      expect(stored?.lastError).toMatch(/Failed to fetch/);
      expect(stored?.nextRetryAt).toBeTruthy();
      expect(Date.parse(stored!.nextRetryAt!)).toBeGreaterThan(Date.now());

      // Immediate retry is skipped because nextRetryAt is in the future (no tight retry loop).
      const skipped = await processMessageQueue();
      expect(skipped.skipped).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Move retry window into the past to simulate the next scheduled attempt.
      stored = await db.messageQueue.get(queued.id);
      await db.messageQueue.put({
        ...stored!,
        nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      });

      const second = await processMessageQueue();
      expect(second.failed).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('failed');
      expect(stored?.attempts).toBe(2);
      expect(stored?.lastError).toMatch(/Failed to fetch/);
      expect(stored?.nextRetryAt).toBeUndefined();

      // Terminal failed records are never retried again automatically.
      const third = await processMessageQueue();
      expect(third.processed).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reports timeouts as retryable network errors', async () => {
      const config = liveConfig({ timeoutMs: 1000 });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          throw err;
        })
      );
      const adapter = new HttpSmsGatewayAdapter(config);
      const res = await adapter.sendMessage(sampleMessage());
      expect(res.status).toBe('failed');
      expect(res.retryable).toBe(true);
      expect(res.error).toMatch(/timed out/i);
    });

    it('redacts raw, URL-encoded, and form-encoded API keys of any length from provider error bodies', async () => {
      const encodedSecret = 'sec ret/key+1234&x';
      const encodedConfig = liveConfig({
        authMode: 'query',
        apiKey: encodedSecret,
        endpointUrl: 'https://sms.example.test/send',
      });
      const encodedBody = `bad ${encodeURIComponent(encodedSecret)} form ${new URLSearchParams({ v: encodedSecret }).toString().slice(2)} raw ${encodedSecret}`;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          text: async () => encodedBody,
        }))
      );
      const adapter = new HttpSmsGatewayAdapter(encodedConfig);
      const res = await adapter.sendMessage(sampleMessage());
      expect(res.status).toBe('failed');
      expect(res.providerResponse).not.toContain(encodedSecret);
      expect(res.providerResponse).not.toContain(encodeURIComponent(encodedSecret));
      expect(res.providerResponse).not.toContain(new URLSearchParams({ v: encodedSecret }).toString().slice(2));
      expect(res.providerResponse).toContain('[REDACTED]');
      expect(res.error).not.toContain(encodedSecret);
      expect(res.error).not.toContain(encodeURIComponent(encodedSecret));

      const shortConfig = liveConfig({ apiKey: 'abc' });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: async () => 'invalid key abc',
        }))
      );
      const shortAdapter = new HttpSmsGatewayAdapter(shortConfig);
      const shortRes = await shortAdapter.sendMessage(sampleMessage());
      expect(shortRes.providerResponse).not.toContain('abc');
      expect(shortRes.providerResponse).toContain('[REDACTED]');
    });

    it('caps provider response bodies before matcher/summary evaluation', async () => {
      const adapter = new HttpSmsGatewayAdapter(liveConfig({ successMatcher: 'needle' }));
      const hugeBody = 'a'.repeat(20_000) + 'needle';
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => hugeBody,
        }))
      );
      const res = await adapter.sendMessage(sampleMessage());
      expect(res.status).toBe('failed');
      expect(res.error).toMatch(/success matcher/i);
      expect((res.providerResponse || '').length).toBeLessThanOrEqual(500);
    });

    it('uses the desktop main-process SMS bridge instead of renderer fetch when available', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const desktopSend = vi.fn(async () => ({
        success: true,
        result: { status: 'provider-accepted', providerResponse: 'DESKTOP_RELAY_OK' },
      }));
      vi.stubGlobal('window', { desktopApi: { sms: { send: desktopSend } } });
      try {
        const adapter = new HttpSmsGatewayAdapter(liveConfig());
        const res = await adapter.sendMessage(sampleMessage());
        expect(fetchMock).not.toHaveBeenCalled();
        expect(desktopSend).toHaveBeenCalledTimes(1);
        expect(res.status).toBe('provider-accepted');
        expect(res.providerResponse).toBe('DESKTOP_RELAY_OK');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('RBAC & secure settings storage', () => {
    it('default-denies SMS gateway configuration writes for non-admin roles and hides config reads', async () => {
      setRoleSession('teacher');
      await expect(saveSmsGatewayConfig(liveConfig())).rejects.toThrow(
        /Access denied|institution:edit_settings|permission/i
      );
      expect(await db.systemSettings.get(SMS_GATEWAY_SETTINGS_KEY)).toBeUndefined();

      // Admin can save; teacher cannot read the stored secret-bearing setting through settings API.
      setRoleSession('admin');
      await saveSmsGatewayConfig(liveConfig());
      expect((await loadSmsGatewayConfig())?.apiKey).toBe('test-secret-key-9876');

      setRoleSession('teacher');
      expect(await loadSmsGatewayConfig()).toBeNull();
    });

    it('persists configuration in durable systemSettings under smsGatewayConfig key', async () => {
      await saveSmsGatewayConfig(liveConfig({ providerName: 'Persisted Gateway' }));
      const row = await db.systemSettings.get(SMS_GATEWAY_SETTINGS_KEY);
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.value) as SmsGatewayConfig;
      expect(parsed.providerName).toBe('Persisted Gateway');
      expect(parsed.enabled).toBe(true);
      expect(parsed.updatedAt).toBeTruthy();
      expect(parsed.updatedBy).toBe('syn_admin');
    });

    it('excludes smsGatewayConfig from generic getAll for both domain spellings and every role', async () => {
      setRoleSession('admin');
      await saveSmsGatewayConfig(liveConfig());

      for (const role of ['teacher', 'admin', 'super_admin'] as const) {
        setRoleSession(role);
        for (const domain of ['system_settings', 'systemSettings']) {
          const rows = await executeCommand<Array<{ key: string; value: string }>>('getAll', domain);
          expect(rows.some((r) => r.key === 'smsGatewayConfig')).toBe(false);
        }
      }

      setRoleSession('admin');
      const protectedRow = await executeCommand<{ key: string; value: string } | null>(
        'getProtectedSetting',
        'systemSettings',
        { key: SMS_GATEWAY_SETTINGS_KEY }
      );
      expect(protectedRow?.value).toContain('test-secret-key-9876');
    });

    it('rejects all non-admin settings mutations on padded/aliased protected keys', async () => {
      setRoleSession('admin');
      await saveSmsGatewayConfig(liveConfig());
      const original = (await db.systemSettings.get(SMS_GATEWAY_SETTINGS_KEY))?.value;

      setRoleSession('teacher');
      const attempts: Array<() => Promise<unknown>> = [
        () => executeCommand('insert', 'systemSettings', { key: ' smsGatewayConfig ', value: '{"enabled":false}' }),
        () => executeCommand('insertOrReplace', 'system_settings', { key: ' smsGatewayConfig', value: '{"enabled":false}' }),
        () => executeCommand('saveSettings', 'systemSettings', { key: 'smsGatewayConfig ', value: '{"enabled":false}' }),
        () =>
          executeCommand('bulkInsertOrReplace', 'systemSettings', {
            items: [{ key: ' smsGatewayConfig ', value: '{"enabled":false}' }],
          }),
        () => executeCommand('delete', 'systemSettings', { id: ' smsGatewayConfig ' }),
        () => executeCommand('bulkDelete', 'system_settings', { ids: [' smsGatewayConfig '] }),
      ];

      for (const attempt of attempts) {
        await expect(attempt()).rejects.toThrow(/Access denied|permission|institution:edit_settings/i);
      }
      expect((await db.systemSettings.get(SMS_GATEWAY_SETTINGS_KEY))?.value).toBe(original);
    });

    it('blocks delegated admins with allowedModules excluding institution from reading/saving SMS config', async () => {
      setRoleSession('admin', ['students', 'communication']);
      await expect(saveSmsGatewayConfig(liveConfig())).rejects.toThrow(
        /Access denied|permission|institution:edit_settings/i
      );

      setRoleSession('super_admin');
      await saveSmsGatewayConfig(liveConfig());

      setRoleSession('admin', ['students']);
      expect((await loadSmsGatewayConfigState()).status).toBe('forbidden');
      expect(await loadSmsGatewayConfig()).toBeNull();
      await expect(
        executeCommand('getProtectedSetting', 'systemSettings', { key: SMS_GATEWAY_SETTINGS_KEY })
      ).rejects.toThrow(/Access denied|permission|institution:edit_settings/i);
      await expect(saveSmsGatewayConfig(liveConfig())).rejects.toThrow(
        /Access denied|permission|institution:edit_settings/i
      );

      const genericRows = await executeCommand<Array<{ key: string }>>('getAll', 'systemSettings');
      expect(genericRows.some((r) => r.key === SMS_GATEWAY_SETTINGS_KEY)).toBe(false);
    });

    it('treats generic messageQueue reads as sensitive in the browser bridge', async () => {
      setRoleSession('teacher');
      await expect(executeCommand('getAll', 'messageQueue')).rejects.toThrow(
        /Access denied|permission|communication:send_sms/i
      );
      setRoleSession('admin');
      await expect(executeCommand('getAll', 'messageQueue')).resolves.toBeDefined();
    });

    it('leaves messages queued (no simulated acceptance) when a teacher processes while live config is enabled', async () => {
      setRoleSession('admin');
      await saveSmsGatewayConfig(liveConfig());
      const queued = await enqueueMessage('stu_1', '+8801712345678', 'Teacher processing test');

      setRoleSession('teacher');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const result = await processMessageQueue();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.skipped).toBe(1);
      const stored = await db.messageQueue.get(queued.id);
      expect(stored?.status).toBe('queued');
      expect(stored?.lastError).toMatch(/not permitted|institution:edit_settings|permission/i);
      expect(stored?.providerResponse).not.toBe('SIMULATED_SUCCESS_ID_12345');
    });

    it('reclaims stale submitted records and leaves fresh submitted records untouched', async () => {
      const staleIso = new Date(Date.now() - STALE_SUBMITTED_LEASE_MS - 60_000).toISOString();
      const freshIso = new Date().toISOString();
      await db.messageQueue.put(
        sampleMessage({
          id: 'msg_stale',
          status: 'submitted',
          attempts: 0,
          lastAttemptAt: staleIso,
          updatedAt: staleIso,
        })
      );
      await db.messageQueue.put(
        sampleMessage({
          id: 'msg_fresh',
          status: 'submitted',
          attempts: 0,
          lastAttemptAt: freshIso,
          updatedAt: freshIso,
        })
      );

      const reclaimed = await reclaimStaleSubmittedMessages();
      expect(reclaimed).toBe(1);
      const stale = await db.messageQueue.get('msg_stale');
      expect(stale?.status).toBe('queued');
      expect(stale?.attempts).toBe(1);
      expect(stale?.lastError).toMatch(/stale/i);
      const fresh = await db.messageQueue.get('msg_fresh');
      expect(fresh?.status).toBe('submitted');
    });

    it('atomically claims due queued messages so a second claim returns none', async () => {
      const firstMsg = await enqueueMessage('stu_1', '+8801712345678', 'A');
      const secondMsg = await enqueueMessage('stu_2', '+8801712345679', 'B');
      const future = sampleMessage({
        id: 'msg_future_retry',
        nextRetryAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await db.messageQueue.put(future);

      const firstClaim = await claimDueQueuedMessages(Date.now());
      expect(firstClaim.map((m) => m.id).sort()).toEqual([firstMsg.id, secondMsg.id].sort());
      expect(firstClaim.every((m) => m.status === 'submitted')).toBe(true);

      const secondClaim = await claimDueQueuedMessages(Date.now());
      expect(secondClaim).toHaveLength(0);
      const futureStored = await db.messageQueue.get('msg_future_retry');
      expect(futureStored?.status).toBe('queued');
    });

    it('surfaces actionable CORS guidance for browser network failures', async () => {
      vi.stubGlobal('window', {});
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('Failed to fetch');
        })
      );
      const adapter = new HttpSmsGatewayAdapter(liveConfig());
      const res = await adapter.sendMessage(sampleMessage());
      expect(res.status).toBe('failed');
      expect(res.retryable).toBe(true);
      expect(res.error).toMatch(/CORS/i);
      expect(res.error).toMatch(/Desktop App/i);
    });
  });
});
