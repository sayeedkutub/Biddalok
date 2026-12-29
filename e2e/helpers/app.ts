import { expect, Page } from '@playwright/test';

/**
 * Synthetic fixture data for E2E tests. Never use real student/institution data.
 */
export const SYNTHETIC_INSTITUTION = {
  nameBn: 'ই২ই টেস্ট উচ্চ বিদ্যালয়',
  nameEn: 'E2E Test High School',
  eiin: '123456',
  adminUser: 'e2eadmin',
  adminPassword: 'E2eTest@2026!',
  studentNameEn: 'Nusrat Jahan',
};

/** First-run 4-step onboarding wizard (empty IndexedDB). */
export async function completeOnboarding(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#onboarding-scroll-container', { timeout: 60_000 });

  // Switch to English for deterministic labels.
  const enBtn = page.getByRole('button', { name: 'English', exact: true });
  if (await enBtn.count()) {
    await enBtn.first().click();
    await page.waitForTimeout(400);
  }

  // Step 1 — Institution Type (Secondary / MPO).
  await page.locator('[data-testid="onboarding-inst-type-select"]').click();
  await page.waitForTimeout(200);
  await page.locator('[role="option"]').filter({ hasText: /^Secondary/ }).first().click();
  await page.waitForTimeout(300);
  const subtype = page.locator('[data-testid="onboarding-inst-subtype-select"]');
  if (await subtype.count()) {
    await subtype.click();
    await page.waitForTimeout(200);
    const mpo = page.locator('[role="option"]').filter({ hasText: /^MPO$/ }).first();
    if (await mpo.count()) {
      await mpo.click();
      await page.waitForTimeout(200);
    }
  }
  await submitOnboardingStep(page);
  await page.waitForFunction(() => document.body.innerText.includes('Step 2 of 4'), null, { timeout: 20_000 });
  await page.waitForTimeout(1200);

  // Step 2 — Institution Identity (Bangla name, English name, required identifiers).
  const inputs = page.locator('#onboarding-scroll-container form input:visible');
  const count = await inputs.count();
  await inputs.nth(0).fill(SYNTHETIC_INSTITUTION.nameBn);
  if (count > 1) await inputs.nth(1).fill(SYNTHETIC_INSTITUTION.nameEn);
  for (let i = 2; i < count; i++) {
    const input = inputs.nth(i);
    const placeholder = (await input.getAttribute('placeholder')) || '';
    if ((await input.getAttribute('required')) !== null || placeholder.includes('123456')) {
      await input.fill(SYNTHETIC_INSTITUTION.eiin);
    }
  }
  await submitOnboardingStep(page);
  await page.waitForFunction(() => document.body.innerText.includes('Step 3 of 4'), null, { timeout: 20_000 });
  await page.waitForTimeout(1200);

  // Step 3 — Address & Head (all optional; accept defaults).
  await submitOnboardingStep(page);
  await page.waitForFunction(() => document.body.innerText.includes('Step 4 of 4'), null, { timeout: 20_000 });
  await page.waitForTimeout(1200);

  // Step 4 — Admin credentials (username + >= 10 char passphrase).
  const adminInput = page
    .locator('#onboarding-scroll-container form input[type="text"]:visible, #onboarding-scroll-container form input:not([type]):visible')
    .first();
  await adminInput.fill(SYNTHETIC_INSTITUTION.adminUser);
  const passwords = page.locator('#onboarding-scroll-container form input[type="password"]:visible');
  const passwordCount = await passwords.count();
  for (let i = 0; i < passwordCount; i++) {
    await passwords.nth(i).fill(SYNTHETIC_INSTITUTION.adminPassword);
  }
  await submitOnboardingStep(page);

  await page.waitForFunction(() => document.getElementById('onboarding-scroll-container') === null, null, {
    timeout: 30_000,
  });
  await page.waitForTimeout(2000);
  await dismissPostOnboardingModals(page);
}

async function submitOnboardingStep(page: Page): Promise<void> {
  await page.locator('#onboarding-scroll-container form button[type="submit"]').click();
}

/** Dismiss the post-onboarding "What's new" modal / login screen if shown. */
export async function dismissPostOnboardingModals(page: Page): Promise<void> {
  const continueBtn = page.getByRole('button', { name: /Continue to Workspace/i });
  if (await continueBtn.count()) {
    await continueBtn.first().click();
    await page.waitForTimeout(800);
  }

  // If the app landed on the login screen instead of an authenticated session, sign in.
  if (await page.locator('input[type="password"]:visible').count()) {
    const userInput = page
      .locator('input[type="text"]:visible, input[name="username"]:visible, input:not([type="password"]):not([type="checkbox"]):visible')
      .first();
    await userInput.fill(SYNTHETIC_INSTITUTION.adminUser);
    await page.locator('input[type="password"]:visible').first().fill(SYNTHETIC_INSTITUTION.adminPassword);
    await page.locator('form button[type="submit"]').first().click();
    await page.waitForFunction(() => document.querySelector('input[type="password"]') === null, null, {
      timeout: 30_000,
    });
    await page.waitForTimeout(1500);
  }
  await page.waitForTimeout(500);
}

/**
 * In headless Chromium, force the anchor-download fallback instead of the native
 * File System Access save dialog so downloads can be captured deterministically.
 */
export async function disableNativeFilePicker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      // The app checks `'showSaveFilePicker' in window`, so overriding the value with
      // a rejecting picker (non-AbortError) deterministically triggers the anchor-download fallback.
      Object.defineProperty(window, 'showSaveFilePicker', {
        configurable: true,
        value: () => Promise.reject(new DOMException('Save picker disabled in E2E', 'NotAllowedError')),
      });
    } catch {
      // ignore
    }
  });
}

/** If the app shows the login screen (e.g. after reload), sign in again. */
export async function ensureAuthenticated(page: Page): Promise<void> {
  if (await page.locator('input[type="password"]:visible').count()) {
    const userInput = page
      .locator('input[type="text"]:visible, input[name="username"]:visible, input:not([type="password"]):not([type="checkbox"]):visible')
      .first();
    await userInput.fill(SYNTHETIC_INSTITUTION.adminUser);
    await page.locator('input[type="password"]:visible').first().fill(SYNTHETIC_INSTITUTION.adminPassword);
    await page.locator('form button[type="submit"]').first().click();
    await page.waitForFunction(() => document.querySelector('input[type="password"]') === null, null, {
      timeout: 30_000,
    });
    await page.waitForTimeout(1500);
  }
}

/** Enroll one synthetic student through the real Admission modal UI. */
export async function enrollStudent(
  page: Page,
  opts: { name?: string; roll?: string } = {}
): Promise<void> {
  const name = opts.name || SYNTHETIC_INSTITUTION.studentNameEn;
  const roll = opts.roll || '001';
  await gotoHash(page, '#/students/admission');
  await page.getByRole('button', { name: /New Admission/i }).click();
  await page.waitForTimeout(1200);
  await page.locator('input[name="name"]').fill(name);
  await page.locator('input[name="roll"]').fill(roll);
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: /Enroll Student/i }).click();
  // Modal closes after successful save.
  await expect(page.getByRole('button', { name: /Enroll Student/i })).toHaveCount(0, { timeout: 20_000 });
  await page.waitForTimeout(800);
}

/** Navigate using the app's HashRouter. */
export async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
  await page.waitForTimeout(2000);
}

/** Read all rows of a Dexie/IndexedDB table from the app's IndexedDB database. */
export async function readIdbTable<T = unknown>(page: Page, tableName: string): Promise<T[]> {
  return page.evaluate(
    ({ dbName, store }) =>
      new Promise<T[]>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            resolve([]);
            return;
          }
          const tx = db.transaction(store, 'readonly');
          const getAll = tx.objectStore(store).getAll();
          getAll.onerror = () => reject(getAll.error);
          getAll.onsuccess = () => {
            resolve(getAll.result as T[]);
            db.close();
          };
        };
      }),
    { dbName: 'BiddalokDB', store: tableName }
  );
}

export async function expectDashboardReady(page: Page): Promise<void> {
  await expect(page.locator('#onboarding-scroll-container')).toHaveCount(0);
  await expect(page.getByText(SYNTHETIC_INSTITUTION.nameEn).first()).toBeVisible({ timeout: 20_000 });
}
