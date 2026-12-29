import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);

describe('Electron SQLite SMS Gateway IPC Hardening', () => {
  let tempDir: string;
  let handlers: Map<string, (...args: any[]) => any>;
  let prevElectronCache: any;
  let dbMod: any;
  const mainFrame = { url: 'http://localhost:3000/' };
  const validEvent = { senderFrame: mainFrame, sender: { mainFrame } };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biddalok-electron-sms-'));
    handlers = new Map();
    const mockIpcMain = {
      handle: (channel: string, fn: (...args: any[]) => any) => handlers.set(channel, fn),
    };
    const mockApp = {
      isPackaged: false,
      getPath: () => tempDir,
      getAppPath: () => tempDir,
    };
    const electronPath = require.resolve('electron');
    prevElectronCache = require.cache[electronPath];
    require.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: { ipcMain: mockIpcMain, app: mockApp, dialog: {}, shell: {} },
    } as any;
    const dbModulePath = path.resolve(process.cwd(), 'electron/database.cjs');
    delete require.cache[dbModulePath];
    dbMod = require(dbModulePath);
    dbMod.initDatabase({});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    try {
      dbMod?.closeDatabase?.();
    } catch {
      // ignore close errors
    }
    if (prevElectronCache) require.cache[require.resolve('electron')] = prevElectronCache;
    else delete require.cache[require.resolve('electron')];
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup race on Windows
    }
  });

  function seedAdminAndTeacher() {
    const setup = handlers.get('auth:setup')!;
    const admin = setup(validEvent, 'admin_sms', 'Admin-SMS-Strong-2026!');
    expect(admin.success).toBe(true);

    const Database = require('better-sqlite3');
    const nodeCrypto = require('crypto');
    const dbPath = path.join(tempDir, 'Database', 'biddalok_offline.sqlite');
    const rawDb = new Database(dbPath);
    const salt = 'abcdef0123456789abcdef0123456789';
    const passHash = nodeCrypto
      .pbkdf2Sync('Teacher-SMS-Strong-2026!', salt, 100000, 64, 'sha512')
      .toString('hex');
    rawDb
      .prepare(
        'INSERT INTO auth_users (id, username, passHash, salt, role, isActive, mustChangePassword) VALUES (?, ?, ?, ?, ?, 1, 0)'
      )
      .run('usr_teacher_sms', 'teacher_sms', passHash, salt, 'teacher');
    rawDb.close();

    const login = handlers.get('auth:login')!;
    const teacher = login(validEvent, 'teacher_sms', 'Teacher-SMS-Strong-2026!');
    expect(teacher.success).toBe(true);
    return { adminToken: admin.token as string, teacherToken: teacher.token as string };
  }

  function liveConfigObject() {
    return {
      enabled: true,
      providerName: 'Electron Relay Gateway',
      endpointUrl: 'https://sms.example.test/api/send',
      method: 'POST',
      authMode: 'header',
      apiKey: 'electron-secret-key-9876',
      apiKeyHeader: 'Authorization',
      apiKeyHeaderPrefix: 'Bearer',
      apiKeyQueryParam: 'api_key',
      senderId: 'BIDDALOK',
      recipientParam: 'to',
      messageParam: 'message',
      senderParam: 'sender',
      payloadTemplate: '',
      postFormat: 'form',
      successMatcher: '',
      failureMatcher: '',
      timeoutMs: 5000,
      maxAttempts: 2,
      retryBaseDelayMs: 1000,
    };
  }

  it('excludes protected SMS config from generic getAll and gates dedicated reads by permission', () => {
    const { adminToken, teacherToken } = seedAdminAndTeacher();
    const invoke = handlers.get('db:invoke')!;
    const saveRes = invoke(
      validEvent,
      'insertOrReplace',
      'system_settings',
      { key: ' smsGatewayConfig ', value: JSON.stringify(liveConfigObject()) },
      adminToken
    );
    expect(saveRes.success).toBe(true);

    for (const token of [adminToken, teacherToken]) {
      for (const domain of ['system_settings', 'systemSettings']) {
        const all = invoke(validEvent, 'getAll', domain, null, token);
        expect(all.success).toBe(true);
        expect(all.data.some((r: any) => r.key === 'smsGatewayConfig')).toBe(false);
      }
    }

    const adminProtected = invoke(
      validEvent,
      'getProtectedSetting',
      'systemSettings',
      { key: 'smsGatewayConfig' },
      adminToken
    );
    expect(adminProtected.success).toBe(true);
    expect(adminProtected.data.value).toContain('electron-secret-key-9876');

    const teacherProtected = invoke(
      validEvent,
      'getProtectedSetting',
      'system_settings',
      { key: 'smsGatewayConfig' },
      teacherToken
    );
    expect(teacherProtected.success).toBe(false);

    const status = invoke(validEvent, 'getSmsGatewayStatus', 'system_settings', null, teacherToken);
    expect(status.success).toBe(true);
    expect(status.data).toEqual({ exists: true, enabled: true });
    expect(JSON.stringify(status.data)).not.toContain('electron-secret-key-9876');

    // Protected settings must never be mirrored into sync_outbox
    const rawDb = require('better-sqlite3')(path.join(tempDir, 'Database', 'biddalok_offline.sqlite'), {
      readonly: true,
    });
    const outboxRow = rawDb
      .prepare("SELECT payload FROM sync_outbox WHERE domain = 'system_settings'")
      .get();
    rawDb.close();
    expect(Boolean(outboxRow)).toBe(false);
  });

  it('sends via the authenticated main-process relay with redirect disabled and no renderer secret exposure', async () => {
    const { adminToken, teacherToken } = seedAdminAndTeacher();
    const invoke = handlers.get('db:invoke')!;
    invoke(
      validEvent,
      'insertOrReplace',
      'system_settings',
      { key: 'smsGatewayConfig', value: JSON.stringify(liveConfigObject()) },
      adminToken
    );

    const smsSend = handlers.get('sms:send')!;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => 'OK',
    }));
    vi.stubGlobal('fetch', fetchMock);

    const teacherSend = await smsSend(validEvent, teacherToken, {
      contactNumber: '+8801712345678',
      messageText: 'Hello',
    });
    expect(teacherSend.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const adminSend = await smsSend(validEvent, adminToken, {
      contactNumber: '+8801712345678',
      messageText: 'Hello guardian',
    });
    expect(adminSend.success).toBe(true);
    expect(adminSend.result.status).toBe('provider-accepted');
    expect(adminSend.result.providerResponse).toBe('OK');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://sms.example.test/api/send');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer electron-secret-key-9876'
    );
    expect(String(init.body)).toContain('Hello+guardian');

    // Unauthenticated calls are rejected
    const unauth = await smsSend(validEvent, '', {
      contactNumber: '+8801712345678',
      messageText: 'Hello',
    });
    expect(unauth.success).toBe(false);
  });

  it('returns sanitized retryable error from main-process relay on network failure', async () => {
    const { adminToken } = seedAdminAndTeacher();
    const invoke = handlers.get('db:invoke')!;
    invoke(
      validEvent,
      'insertOrReplace',
      'system_settings',
      { key: 'smsGatewayConfig', value: JSON.stringify(liveConfigObject()) },
      adminToken
    );
    const smsSend = handlers.get('sms:send')!;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Failed to fetch electron-secret-key-9876');
      })
    );

    const res = await smsSend(validEvent, adminToken, {
      contactNumber: '+8801712345678',
      messageText: 'Network test',
    });
    expect(res.success).toBe(true);
    expect(res.result.status).toBe('failed');
    expect(res.result.retryable).toBe(true);
    expect(res.result.error).toContain('Failed to fetch');
    expect(res.result.error).not.toContain('electron-secret-key-9876');
    expect(JSON.stringify(res.result)).not.toContain('electron-secret-key-9876');
  });
});
