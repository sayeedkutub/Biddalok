import { test, expect, Page } from '@playwright/test';
import {
  completeOnboarding,
  enrollStudent,
  ensureAuthenticated,
  gotoHash,
  readIdbTable,
  SYNTHETIC_INSTITUTION,
} from './helpers/app';

/** Select the enrolled student's class explicitly (default selection order is not deterministic). */
async function selectClass6(page: Page): Promise<void> {
  const classSelect = page.locator('select').filter({ has: page.locator('option', { hasText: /^Class 6$/ }) }).first();
  await expect(classSelect).toBeVisible({ timeout: 30_000 });
  await classSelect.selectOption({ label: 'Class 6' });
  await page.waitForTimeout(1200);
}

test.describe('Examination & grading', () => {
  test('enters marks in the real mark-entry grid, computes grade/GPA, persists and shows reports', async ({ page }) => {
    await completeOnboarding(page);
    await enrollStudent(page, { name: SYNTHETIC_INSTITUTION.studentNameEn, roll: '001' });

    await gotoHash(page, '#/exam?tab=results');
    await selectClass6(page);

    // Wait for the mark-entry grid with the enrolled student row.
    const grid = page.locator('table').first();
    await expect(grid).toBeVisible({ timeout: 30_000 });
    await expect(grid).toContainText(SYNTHETIC_INSTITUTION.studentNameEn, { timeout: 20_000 });

    // Read component columns (headers look like "CQ Max 70", "MCQ Max 30") and fill 80% of each max.
    const headers = await grid.locator('thead th').allInnerTexts();
    const maxes: number[] = [];
    for (const header of headers) {
      const match = header.match(/Max\s+(\d+)/);
      if (match) maxes.push(Number(match[1]));
    }
    expect(maxes.length).toBeGreaterThan(0);

    const row = grid.locator('tbody tr').first();
    const inputs = row.locator('input');
    await expect(inputs).toHaveCount(maxes.length);

    let expectedTotal = 0;
    for (let i = 0; i < maxes.length; i++) {
      const value = Math.floor(maxes[i] * 0.8);
      expectedTotal += value;
      await inputs.nth(i).fill(String(value));
      await page.waitForTimeout(80);
    }

    // Auto-save debounce (300ms) + grade/GPA evaluation in the same row.
    await expect(page.getByText('Saved', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    const rowText = (await row.innerText()).replace(/\s+/g, ' ').trim();
    expect(rowText).toContain(String(expectedTotal));
    expect(rowText).toContain('A+');
    expect(rowText).toContain('5.00');
    expect(rowText).toContain('Pass');

    // Report views (Tabulation + Marksheet) open with the student's result.
    await page.getByRole('button', { name: 'Tabulation', exact: true }).click();
    const tabulationModal = page.locator('.fixed.inset-0').filter({ hasText: 'Tabulation Sheet' }).last();
    await expect(tabulationModal).toBeVisible({ timeout: 20_000 });
    await expect(tabulationModal).toContainText(SYNTHETIC_INSTITUTION.studentNameEn);
    await tabulationModal.getByRole('button', { name: 'Close' }).click();
    await page.waitForTimeout(500);

    await page.getByRole('button', { name: 'Marksheet', exact: true }).click();
    const marksheetModal = page.locator('.fixed.inset-0').filter({ hasText: 'Marksheet Studio' }).last();
    await expect(marksheetModal).toBeVisible({ timeout: 20_000 });
    await expect(marksheetModal).toContainText(SYNTHETIC_INSTITUTION.studentNameEn);
    await marksheetModal.getByRole('button', { name: 'Close' }).click();
    await page.waitForTimeout(500);

    // Reload + re-auth: saved marks persist in IndexedDB (examResults table).
    // NOTE: post-reload UI re-hydration of subject mappings is tracked separately —
    // this assertion verifies durable persistence of the entered marks.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await ensureAuthenticated(page);

    const results = await readIdbTable<{
      studentDbId?: string;
      studentId?: string;
      subjectId?: string;
      examId?: string;
      cqMarksObtained?: number;
      mcqMarksObtained?: number;
      practicalMarksObtained?: number;
      continuousMarksObtained?: number;
    }>(page, 'examResults');

    const persisted = results.find(
      (r) =>
        (r.studentDbId || r.studentId) &&
        (r.cqMarksObtained !== undefined || r.mcqMarksObtained !== undefined)
    );
    expect(persisted).toBeTruthy();
    const persistedTotal =
      Number(persisted?.cqMarksObtained || 0) +
      Number(persisted?.mcqMarksObtained || 0) +
      Number(persisted?.practicalMarksObtained || 0) +
      Number(persisted?.continuousMarksObtained || 0);
    expect(persistedTotal).toBe(expectedTotal);
  });
});
