import { test, expect } from '@playwright/test';
import {
  completeOnboarding,
  ensureAuthenticated,
  expectDashboardReady,
  SYNTHETIC_INSTITUTION,
} from './helpers/app';

test.describe('First-run onboarding', () => {
  test('empty install opens the 4-step onboarding wizard with zero console errors', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#onboarding-scroll-container', { timeout: 60_000 });

    const stepCount = await page.locator('#onboarding-scroll-container nav > div').count();
    expect(stepCount).toBe(4);
    expect(pageErrors).toEqual([]);
  });

  test('completes onboarding with synthetic data, reaches dashboard, and persists across reload', async ({ page }) => {
    await completeOnboarding(page);
    await expectDashboardReady(page);

    // Institution identity is shown in the authenticated shell.
    await expect(page.getByText(SYNTHETIC_INSTITUTION.nameEn).first()).toBeVisible();

    // Reload: institutional data persists and onboarding does not reappear.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await ensureAuthenticated(page);
    await expect(page.locator('#onboarding-scroll-container')).toHaveCount(0);
    await expect(page.getByText(SYNTHETIC_INSTITUTION.nameEn).first()).toBeVisible({ timeout: 30_000 });
  });
});
