import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, Page } from '@playwright/test';
import {
  completeOnboarding,
  disableNativeFilePicker,
  enrollStudent,
  ensureAuthenticated,
  gotoHash,
  SYNTHETIC_INSTITUTION,
} from './helpers/app';

const BACKUP_PASSPHRASE = 'E2E-Backup-Pass-2026';

/** Creates an encrypted .bdlk backup from the System → Database & Backup screen and returns its file path. */
async function createBackup(page: Page): Promise<string> {
  await gotoHash(page, '#/system');
  await expect(page.getByRole('button', { name: /Create & Download Backup \(\.bdlk\)/i })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole('button', { name: /Create & Download Backup \(\.bdlk\)/i }).click();

  const modal = page.locator('.fixed.inset-0').filter({ hasText: 'Authenticated Encrypted Institution Backup' }).last();
  await expect(modal).toBeVisible({ timeout: 20_000 });

  const passwordInputs = modal.locator('input[type="password"]');
  await expect(passwordInputs).toHaveCount(2);
  await passwordInputs.nth(0).fill(BACKUP_PASSPHRASE);
  await passwordInputs.nth(1).fill(BACKUP_PASSPHRASE);

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    modal.getByRole('button', { name: /Generate & Download \.bdlk/i }).click(),
  ]);

  // Wait for the success receipt and close the export modal.
  await expect(modal.getByText('Backup Verified & Saved Successfully!')).toBeVisible({ timeout: 30_000 });
  await modal.getByRole('button', { name: 'Done', exact: true }).click();
  await page.waitForTimeout(500);

  const filePath = await download.path();
  expect(filePath).toBeTruthy();

  const bytes = fs.readFileSync(filePath as string);
  expect(bytes.length).toBeGreaterThan(1000);
  // The archive must be encrypted — student PII must not appear in plaintext.
  expect(bytes.toString('utf8')).not.toContain(SYNTHETIC_INSTITUTION.studentNameEn);

  return filePath as string;
}

/** Uploads a backup archive into the restore modal and unlocks it with the given passphrase. */
async function uploadBackup(page: Page, filePath: string): Promise<void> {
  await gotoHash(page, '#/system');
  const fileInput = page.locator('input[type="file"][accept*=".bdlk"]');
  await fileInput.setInputFiles(filePath);

  // Restore modal opens with the passphrase unlock form.
  await expect(page.getByPlaceholder('Enter backup passphrase...')).toBeVisible({ timeout: 30_000 });
}

async function unlockAndExecuteRestore(page: Page, passphrase: string): Promise<void> {
  const modal = page.locator('.fixed.inset-0').filter({ hasText: 'Backup Integrity Verification & Restore' }).last();
  const passwordInput = page.getByPlaceholder('Enter backup passphrase...');
  await passwordInput.fill(passphrase);
  await modal.getByRole('button', { name: /Unlock & Verify/i }).click();
}

test.describe('Encrypted backup & restore (.bdlk)', () => {
  test('creates an encrypted backup, rejects a wrong passphrase, and restores with the right one', async ({ page }) => {
    await disableNativeFilePicker(page);
    await completeOnboarding(page);
    await enrollStudent(page);

    const backupPath = await createBackup(page);

    await uploadBackup(page, backupPath);

    // Wrong passphrase must be rejected.
    await unlockAndExecuteRestore(page, 'Wrong-Passphrase-2026');
    await expect(page.getByText(/Incorrect backup passphrase/i).first()).toBeVisible({ timeout: 20_000 });

    // Correct passphrase verifies integrity and unlocks the restore.
    await unlockAndExecuteRestore(page, BACKUP_PASSPHRASE);
    await expect(page.getByText(/Integrity Verified/i).first()).toBeVisible({ timeout: 30_000 });

    await page.getByRole('button', { name: /Confirm & Execute Restore/i }).click();
    await expect(page.getByText('Database Restore Completed Successfully!')).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.waitForTimeout(800);

    // Data is intact after reload.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await ensureAuthenticated(page);
    await gotoHash(page, '#/students/list');
    await expect(page.getByText(SYNTHETIC_INSTITUTION.studentNameEn).first()).toBeVisible({ timeout: 20_000 });
  });

  test('restores the backup onto a fresh device (new browser context → onboarding → restore)', async ({
    page,
    browser,
  }) => {
    await disableNativeFilePicker(page);
    await completeOnboarding(page);
    await enrollStudent(page);

    const backupPath = await createBackup(page);

    // Copy the downloaded archive out of the first context's temp download dir.
    const copiedPath = path.join(os.tmpdir(), `biddalok-e2e-backup-${Date.now()}.bdlk`);
    fs.copyFileSync(backupPath, copiedPath);

    // Brand-new device = brand-new browser context (empty IndexedDB).
    const freshContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const freshPage = await freshContext.newPage();
    try {
      await disableNativeFilePicker(freshPage);
      await completeOnboarding(freshPage);

      // Fresh device has no students yet.
      await gotoHash(freshPage, '#/students/list');
      await expect(freshPage.getByText(SYNTHETIC_INSTITUTION.studentNameEn)).toHaveCount(0);

      // Restore the encrypted archive onto the fresh device.
      await uploadBackup(freshPage, copiedPath);
      await unlockAndExecuteRestore(freshPage, BACKUP_PASSPHRASE);
      await expect(freshPage.getByText(/Integrity Verified/i).first()).toBeVisible({ timeout: 30_000 });
      await freshPage.getByRole('button', { name: /Confirm & Execute Restore/i }).click();
      await expect(freshPage.getByText('Database Restore Completed Successfully!')).toBeVisible({
        timeout: 60_000,
      });

      // Student is back after restore + reload.
      await freshPage.reload({ waitUntil: 'domcontentloaded' });
      await freshPage.waitForTimeout(2500);
      await ensureAuthenticated(freshPage);
      await gotoHash(freshPage, '#/students/list');
      await expect(freshPage.getByText(SYNTHETIC_INSTITUTION.studentNameEn).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await freshContext.close();
      fs.rmSync(copiedPath, { force: true });
    }
  });
});
