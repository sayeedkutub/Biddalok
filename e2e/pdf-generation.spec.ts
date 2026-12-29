import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import {
  completeOnboarding,
  disableNativeFilePicker,
  enrollStudent,
  gotoHash,
} from './helpers/app';

test.describe('PDF generation', () => {
  test('Executive PDF export produces a real, non-empty PDF download', async ({ page }) => {
    await disableNativeFilePicker(page);
    await completeOnboarding(page);
    await enrollStudent(page);

    await gotoHash(page, '#/reports');

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90_000 }),
      page.getByRole('button', { name: /Executive PDF/i }).click(),
    ]);

    expect(download.suggestedFilename().toLowerCase().endsWith('.pdf')).toBeTruthy();

    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const bytes = fs.readFileSync(filePath as string);

    // Real PDF binary: magic header, meaningful size, EOF marker.
    expect(bytes.length).toBeGreaterThan(5000);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(bytes.subarray(-32).toString('latin1')).toContain('%%EOF');
  });
});
