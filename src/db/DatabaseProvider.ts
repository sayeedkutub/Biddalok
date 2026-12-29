import { executeCommand } from '../store/commandBridge';

export const DatabaseProvider = {
  async queryStudents(filters: any, limit: number, offset: number): Promise<{ data: any[], total: number }> {
    return executeCommand('queryStudents', 'students', { filters, limit, offset });
  },

  async getAll<T>(tableName: string): Promise<T[]> {
    return executeCommand<T[]>('getAll', tableName);
  },

  async getSettings(key: string): Promise<any> {
    try {
      const all = await executeCommand<any[]>('getAll', 'system_settings');
      const row = all?.find(r => r.key === key);
      if (!row) return null;
      return typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    } catch {
      return null;
    }
  },

  /**
   * Permissioned read of a protected setting (e.g. smsGatewayConfig).
   * Requires `institution:edit_settings`; never exposed through generic getAll.
   */
  async getProtectedSetting(key: string): Promise<{ key: string; value: string } | null> {
    const row = await executeCommand<{ key: string; value: string } | null>(
      'getProtectedSetting',
      'system_settings',
      { key }
    );
    if (!row || typeof row !== 'object' || typeof row.value !== 'string') return null;
    return { key: String(row.key || key), value: row.value };
  },

  /**
   * Non-secret status marker for queue processing by non-admin sessions.
   */
  async getSmsGatewayStatus(): Promise<{ exists: boolean; enabled: boolean }> {
    try {
      const status = await executeCommand<{ exists?: boolean; enabled?: boolean }>(
        'getSmsGatewayStatus',
        'system_settings'
      );
      return { exists: Boolean(status?.exists), enabled: Boolean(status?.enabled) };
    } catch {
      return { exists: false, enabled: false };
    }
  },

  async saveSettings(key: string, value: any): Promise<void> {
    const valStr = typeof value === 'string' ? value : JSON.stringify(value);
    await executeCommand('insertOrReplace', 'system_settings', { key, value: valStr });
  },

  async insertOrReplace(tableName: string, data: any): Promise<void> {
    await executeCommand('insertOrReplace', tableName, data);
  },

  async bulkInsertOrReplace(tableName: string, items: any[]): Promise<void> {
    await executeCommand('bulkInsertOrReplace', tableName, { items });
  },

  async delete(tableName: string, id: string): Promise<void> {
    await executeCommand('delete', tableName, { id });
  },

  async bulkDelete(tableName: string, ids: string[]): Promise<void> {
    await executeCommand('bulkDelete', tableName, { ids });
  },

  async createPreUpgradeBackup(revision: number): Promise<{ backedUp: boolean; path?: string; sizeBytes?: number; mode?: string; error?: string }> {
    const { isDesktopApp } = await import('../store/sqliteBridge');
    const desktop = isDesktopApp();
    try {
      const res = await executeCommand<any>('createPreUpgradeBackup', 'system_settings', { revision });
      if (res && typeof res === 'object') return res;
      return { backedUp: false, mode: desktop ? 'sqlite' : 'web', error: desktop ? 'Empty backup response from SQLite' : undefined };
    } catch (err: any) {
      return {
        backedUp: false,
        mode: desktop ? 'sqlite' : 'web',
        error: err?.message || 'Pre-upgrade backup failed',
      };
    }
  }
};
