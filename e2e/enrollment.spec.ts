import { test, expect } from '@playwright/test';
import {
  completeOnboarding,
  enrollStudent,
  ensureAuthenticated,
  gotoHash,
  readIdbTable,
  SYNTHETIC_INSTITUTION,
} from './helpers/app';

test.describe('Student enrollment', () => {
  test('enrolls a synthetic student via the real Admission modal and persists it', async ({ page }) => {
    await completeOnboarding(page);
    await enrollStudent(page, { name: SYNTHETIC_INSTITUTION.studentNameEn, roll: '001' });

    // Directory shows the student.
    await gotoHash(page, '#/students/list');
    await expect(page.getByText(SYNTHETIC_INSTITUTION.studentNameEn).first()).toBeVisible({ timeout: 20_000 });

    // Durable IndexedDB persistence: students table has the record with generated ID + roll.
    const students = await readIdbTable<{ id: string; name?: string; roll?: string; studentId?: string; class?: string }>(
      page,
      'students'
    );
    expect(students.length).toBe(1);
    expect(students[0].name).toBe(SYNTHETIC_INSTITUTION.studentNameEn);
    expect(students[0].roll).toBe('001');
    expect(students[0].studentId).toBeTruthy();
    expect(students[0].class).toBeTruthy();

    // Reload + re-auth: the record is still listed.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await ensureAuthenticated(page);
    await gotoHash(page, '#/students/list');
    await expect(page.getByText(SYNTHETIC_INSTITUTION.studentNameEn).first()).toBeVisible({ timeout: 20_000 });
  });
});
