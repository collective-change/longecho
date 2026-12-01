import { test, expect } from "@playwright/test";

const PROJECT_ID = "demo-mipa";
const AUTH_EMULATOR = "http://127.0.0.1:9099";

async function createEmulatorUser(email, password) {
  const res = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    }
  );
  if (!res.ok) {
    throw new Error(`Failed to create E2E reset user: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function triggerPasswordResetOobCode(email) {
  const sendRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestType: "PASSWORD_RESET", email })
    }
  );
  if (!sendRes.ok) {
    throw new Error(`Failed to request OOB code: ${sendRes.status} ${await sendRes.text()}`);
  }

  const listRes = await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  if (!listRes.ok) {
    throw new Error(`Failed to read emulator OOB codes: ${listRes.status} ${await listRes.text()}`);
  }
  const data = await listRes.json();
  const matching = (data.oobCodes || [])
    .filter((entry) => entry.email === email && entry.requestType === "PASSWORD_RESET")
    .pop();
  if (!matching || !matching.oobCode) {
    throw new Error(`No PASSWORD_RESET oobCode generated for ${email}`);
  }
  return matching.oobCode;
}

test.describe("todo515: In-App Password Recovery Flow (/auth/reset-password)", () => {
  test("renders graceful error guidance when oobCode is missing or invalid", async ({ page }) => {
    await page.goto("/auth/reset-password", { waitUntil: "load" });
    await expect(page.locator("[data-test='reset-state-invalid']")).toBeVisible();

    await page.goto("/auth/reset-password?mode=resetPassword&oobCode=nonexistent-code", {
      waitUntil: "load"
    });
    await expect(page.locator("[data-test='reset-state-invalid']")).toBeVisible();
    await expect(page.locator("[data-test='reset-request-new-email']")).toBeVisible();
  });

  test("verifies oobCode, validates strength, confirms reset, and redirects to login", async ({
    page
  }) => {
    const email = `reset-${Date.now()}@demo-mipa.local`;
    const oldPassword = "OldPassword123!";
    const newPassword = "NewStrongPassword456!";

    await createEmulatorUser(email, oldPassword);
    const oobCode = await triggerPasswordResetOobCode(email);

    await page.goto(
      `/auth/reset-password?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}`,
      { waitUntil: "load" }
    );

    await expect(page.locator("[data-test='reset-state-ready']")).toBeVisible();
    await expect(page.locator("[data-test='reset-account-banner']")).toContainText(email);

    const newPwdInput = page.locator("input[name='newPassword']");
    const confirmPwdInput = page.locator("input[name='confirmPassword']");
    const submitBtn = page.locator("[data-test='reset-submit-btn']");

    await newPwdInput.fill("weak");
    await confirmPwdInput.fill("weak");
    await expect(submitBtn).toBeDisabled();

    await newPwdInput.fill(newPassword);
    await confirmPwdInput.fill(newPassword);
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    await expect(page).toHaveURL(/\/auth\?tab=login/, { timeout: 15000 });

    // Verify new password signs in via Firebase Auth Emulator
    const signInRes = await fetch(
      `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: newPassword, returnSecureToken: true })
      }
    );
    expect(signInRes.ok).toBe(true);

    // Re-visiting a consumed oobCode must surface invalid state gracefully
    await page.goto(
      `/auth/reset-password?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}`,
      { waitUntil: "load" }
    );
    await expect(page.locator("[data-test='reset-state-invalid']")).toBeVisible();
  });
});
