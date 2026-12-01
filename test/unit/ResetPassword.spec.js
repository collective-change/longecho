import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import routes from "@/router/routes";
import { isPublicPath } from "@/router/public-paths";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";

const { mockNotifyCreate, mockVerifyPasswordResetCode, mockConfirmPasswordReset, mockSendPasswordResetEmail } =
  vi.hoisted(() => ({
    mockNotifyCreate: vi.fn(),
    mockVerifyPasswordResetCode: vi.fn(),
    mockConfirmPasswordReset: vi.fn(),
    mockSendPasswordResetEmail: vi.fn()
  }));

vi.mock("quasar", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Notify: {
      ...actual.Notify,
      create: (...args) => mockNotifyCreate(...args)
    }
  };
});

vi.mock("@/store/store-auth", async () => {
  const { defineStore } = await import("pinia");
  const useAuthStore = defineStore("auth", {
    state: () => ({ loggedIn: false, userId: null, user: null }),
    actions: {
      verifyPasswordResetCode: (...args) => mockVerifyPasswordResetCode(...args),
      confirmPasswordReset: (...args) => mockConfirmPasswordReset(...args),
      sendPasswordResetEmail: (...args) => mockSendPasswordResetEmail(...args)
    }
  });
  return { useAuthStore, default: useAuthStore };
});

import ResetPassword from "@/pages/ResetPassword.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountResetPassword({
  query = { mode: "resetPassword", oobCode: "valid-oob-123" },
  locale = "en-us",
  redirectDelayMs = 0
} = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = {
    replace: vi.fn(),
    push: vi.fn()
  };

  const wrapper = mount(ResetPassword, {
    props: { redirectDelayMs },
    global: {
      plugins: [
        [Quasar, { components }],
        pinia,
        createI18n({ legacy: true, locale, messages })
      ],
      mocks: {
        $route: { path: "/auth/reset-password", query },
        $router: router
      },
      stubs: {
        "q-page": { template: "<div class='q-page'><slot /></div>" }
      }
    }
  });

  return { wrapper, router };
}

describe("ResetPassword.vue & /auth/reset-password route (todo515)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFeatureFlags();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetFeatureFlags();
  });

  it("registers /auth/reset-password as a public route", () => {
    const rootChildren = routes[0]?.children || [];
    const resetRoute = rootChildren.find((r) => r.path === "/auth/reset-password");
    expect(resetRoute).toBeDefined();
    expect(resetRoute.name).toBe("reset-password");
    expect(isPublicPath("/auth/reset-password")).toBe(true);
  });

  it("shows verifying state while oobCode check is pending, then reveals the reset form", async () => {
    let resolveVerify;
    mockVerifyPasswordResetCode.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveVerify = resolve;
      })
    );

    const { wrapper } = mountResetPassword();
    expect(wrapper.find("[data-test='reset-state-verifying']").exists()).toBe(true);

    resolveVerify("member@tzuchi.org.tw");
    await flushPromises();

    expect(mockVerifyPasswordResetCode).toHaveBeenCalledWith("valid-oob-123");
    expect(wrapper.find("[data-test='reset-state-ready']").exists()).toBe(true);
    expect(wrapper.find("[data-test='reset-account-banner']").text()).toContain("member@tzuchi.org.tw");
  });

  it("handles missing oobCode, unsupported mode, expired code, and invalid code gracefully", async () => {
    const missing = mountResetPassword({ query: {} }).wrapper;
    await flushPromises();
    expect(missing.find("[data-test='reset-state-invalid']").exists()).toBe(true);
    expect(missing.text()).toContain("missing a verification code");
    expect(mockVerifyPasswordResetCode).not.toHaveBeenCalled();

    const wrongMode = mountResetPassword({
      query: { mode: "verifyEmail", oobCode: "abc" }
    }).wrapper;
    await flushPromises();
    expect(wrongMode.find("[data-test='reset-state-invalid']").exists()).toBe(true);
    expect(wrongMode.text()).toContain("not a valid password reset request");
    expect(mockVerifyPasswordResetCode).not.toHaveBeenCalled();

    mockVerifyPasswordResetCode.mockRejectedValueOnce(
      Object.assign(new Error("Expired"), { code: "auth/expired-action-code" })
    );
    const expired = mountResetPassword({ query: { oobCode: "old-code" } }).wrapper;
    await flushPromises();
    expect(expired.find("[data-test='reset-state-invalid']").exists()).toBe(true);
    expect(expired.text()).toContain("Reset link has expired");

    mockVerifyPasswordResetCode.mockRejectedValueOnce(
      Object.assign(new Error("Invalid"), { code: "auth/invalid-action-code" })
    );
    const invalid = mountResetPassword({ query: { oobCode: "bad-code" } }).wrapper;
    await flushPromises();
    expect(invalid.find("[data-test='reset-state-invalid']").exists()).toBe(true);
    expect(invalid.text()).toContain("invalid or has already been used");

    // Inline recovery form sends a fresh reset link
    mockSendPasswordResetEmail.mockResolvedValueOnce(undefined);
    await invalid.find("input[name='recoveryEmail']").setValue("member@tzuchi.org.tw");
    await invalid.find("[data-test='reset-state-invalid'] form").trigger("submit.prevent");
    await flushPromises();
    expect(mockSendPasswordResetEmail).toHaveBeenCalledWith({ email: "member@tzuchi.org.tw" });
    expect(invalid.find("[data-test='reset-new-link-sent']").exists()).toBe(true);
  });

  it("validates password strength & match, confirms reset, shows toast, and redirects to login", async () => {
    mockVerifyPasswordResetCode.mockResolvedValueOnce("member@tzuchi.org.tw");
    mockConfirmPasswordReset.mockResolvedValueOnce(undefined);

    const { wrapper, router } = mountResetPassword({ redirectDelayMs: 0 });
    await flushPromises();

    const submitBtn = () => wrapper.find("[data-test='reset-submit-btn']");
    expect(submitBtn().attributes("disabled")).toBeDefined();

    // Weak password keeps submit disabled and renders Weak meter
    await wrapper.find("input[name='newPassword']").setValue("short");
    await wrapper.find("input[name='confirmPassword']").setValue("short");
    expect(wrapper.find("[data-test='password-strength-label']").text()).toBe("Weak");
    expect(submitBtn().attributes("disabled")).toBeDefined();

    // Strong but mismatched keeps submit disabled
    await wrapper.find("input[name='newPassword']").setValue("StrongPass1!");
    await wrapper.find("input[name='confirmPassword']").setValue("DifferentPass1!");
    expect(wrapper.find("[data-test='password-strength-label']").text()).toBe("Strong");
    expect(submitBtn().attributes("disabled")).toBeDefined();

    // Matching strong password enables submit and completes confirmation
    await wrapper.find("input[name='confirmPassword']").setValue("StrongPass1!");
    expect(submitBtn().attributes("disabled")).toBeUndefined();

    await wrapper.find("[data-test='reset-state-ready'] form").trigger("submit.prevent");
    await flushPromises();

    expect(mockConfirmPasswordReset).toHaveBeenCalledWith({
      oobCode: "valid-oob-123",
      newPassword: "StrongPass1!"
    });
    expect(wrapper.vm.newPassword).toBe("");
    expect(wrapper.vm.confirmPassword).toBe("");
    expect(wrapper.find("[data-test='reset-state-confirmed']").exists()).toBe(true);
    expect(mockNotifyCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "positive",
        message: "Your password has been updated. Please sign in with your new password."
      })
    );
    expect(router.replace).toHaveBeenCalledWith({
      path: "/auth",
      query: { tab: "login" }
    });
  });

  it("supports retrying after transient verification errors and surfaces submit errors", async () => {
    mockVerifyPasswordResetCode
      .mockRejectedValueOnce(
        Object.assign(new Error("Network down"), { code: "auth/network-request-failed" })
      )
      .mockResolvedValueOnce("member@tzuchi.org.tw");

    const { wrapper } = mountResetPassword();
    await flushPromises();
    expect(wrapper.find("[data-test='reset-state-verify-error']").exists()).toBe(true);

    await wrapper.find("[data-test='reset-retry-verify-btn']").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-test='reset-state-ready']").exists()).toBe(true);

    // Server-side weak-password error surfaces inline error banner
    mockConfirmPasswordReset.mockRejectedValueOnce(
      Object.assign(new Error("Weak"), { code: "auth/weak-password" })
    );
    await wrapper.find("input[name='newPassword']").setValue("ValidPass1");
    await wrapper.find("input[name='confirmPassword']").setValue("ValidPass1");
    await wrapper.find("[data-test='reset-state-ready'] form").trigger("submit.prevent");
    await flushPromises();

    expect(wrapper.find("[data-test='reset-inline-error']").exists()).toBe(true);
  });

  it("renders a safe fallback notice when inAppPasswordReset flag is disabled", async () => {
    initFeatureFlags({ flags: { inAppPasswordReset: { enabled: false } } });
    const { wrapper } = mountResetPassword();
    await flushPromises();
    expect(wrapper.find("[data-test='reset-state-disabled']").exists()).toBe(true);
    expect(mockVerifyPasswordResetCode).not.toHaveBeenCalled();
  });

  it("renders zh-tw localization and keeps zero Chinese characters in en-us i18n", async () => {
    mockVerifyPasswordResetCode.mockResolvedValueOnce("member@tzuchi.org.tw");
    const { wrapper } = mountResetPassword({ locale: "zh-tw" });
    await flushPromises();
    expect(wrapper.text()).toContain("重設您的密碼");
    expect(wrapper.text()).toContain("更新密碼");

    const enUs = fs.readFileSync(path.resolve(process.cwd(), "src/i18n/en-us/index.js"), "utf8");
    expect(/[\u4e00-\u9fff]/.test(enUs)).toBe(false);
  });
});
