import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";

const {
  mockNotifyCreate,
  mockResolveMfaWithTotp,
  mockResolveMfaWithBackupCode,
  mockClearMfaChallenge,
  mockRefreshMfaStatus,
  mockStartTotpEnrollment,
  mockCompleteTotpEnrollment,
  mockGenerateMfaBackupCodes,
  mockUnenrollTotpFactor
} = vi.hoisted(() => ({
  mockNotifyCreate: vi.fn(),
  mockResolveMfaWithTotp: vi.fn(),
  mockResolveMfaWithBackupCode: vi.fn(),
  mockClearMfaChallenge: vi.fn(),
  mockRefreshMfaStatus: vi.fn(),
  mockStartTotpEnrollment: vi.fn(),
  mockCompleteTotpEnrollment: vi.fn(),
  mockGenerateMfaBackupCodes: vi.fn(),
  mockUnenrollTotpFactor: vi.fn()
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
    state: () => ({
      loggedIn: false,
      userId: null,
      user: null,
      mfaChallenge: null,
      mfaStatus: {
        enabled: false,
        enrolledFactors: [],
        remainingBackupCodes: null,
        totalBackupCodes: 0,
        generatedAt: null,
        loaded: false
      }
    }),
    actions: {
      registerUser: vi.fn(),
      loginUser: vi.fn(),
      sendPasswordResetEmail: vi.fn(),
      loginWithGoogle: vi.fn(),
      loginWithMicrosoft: vi.fn(),
      loginWithApple: vi.fn(),
      loginWithCustomToken: vi.fn(),
      resolveMfaWithTotp: (...args) => mockResolveMfaWithTotp(...args),
      resolveMfaWithBackupCode: (...args) => mockResolveMfaWithBackupCode(...args),
      clearMfaChallenge(...args) {
        this.mfaChallenge = null;
        return mockClearMfaChallenge(...args);
      },
      refreshMfaStatus: (...args) => mockRefreshMfaStatus(...args),
      startTotpEnrollment: (...args) => mockStartTotpEnrollment(...args),
      completeTotpEnrollment: (...args) => mockCompleteTotpEnrollment(...args),
      generateMfaBackupCodes: (...args) => mockGenerateMfaBackupCodes(...args),
      unenrollTotpFactor: (...args) => mockUnenrollTotpFactor(...args),
      deleteAccount: vi.fn()
    }
  });
  return { useAuthStore, default: useAuthStore };
});

import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import MfaSecurityCard from "@/components/Settings/MfaSecurityCard.vue";
import LoginRegister from "@/components/Auth/LoginRegister.vue";
import PageSettings from "@/pages/PageSettings.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountWithStore(Component, { props = {}, locale = "en-us", patchAuth = {} } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const auth = useAuthStore(pinia);
  auth.$patch(patchAuth);
  useOrgsStore(pinia).$patch({ orgs: [] });

  const wrapper = mount(Component, {
    props,
    global: {
      plugins: [
        [Quasar, { components }],
        pinia,
        createI18n({ legacy: true, locale, messages })
      ],
      directives: {
        ripple: () => {},
        closePopup: () => {}
      },
      stubs: {
        "q-page": { template: "<div class='q-page'><slot /></div>" },
        "router-link": {
          props: ["to"],
          template: "<a :href='to'><slot /></a>"
        },
        QDialog: {
          template: "<div class='q-dialog-stub'><slot /></div>"
        }
      }
    }
  });

  return { wrapper, auth };
}

describe("MfaSecurityCard.vue & PageSettings integration (todo516)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFeatureFlags();
  });

  afterEach(() => {
    resetFeatureFlags();
  });

  it("mounts the 2FA security card inside PageSettings", () => {
    const { wrapper } = mountWithStore(PageSettings, {
      patchAuth: {
        loggedIn: true,
        userId: "u-1",
        user: { uid: "u-1", email: "user@tzuchi.org.tw" }
      }
    });
    expect(wrapper.find("[data-test='mfa-security-card']").exists()).toBe(true);
  });

  it("completes QR enrollment, verifies 6-digit token, displays 8 backup codes, and requires acknowledgement", async () => {
    const backupCodes = [
      "AAAAA-BBBBB",
      "CCCCC-DDDDD",
      "EEEEE-FFFFF",
      "GGGGG-HHHHH",
      "JJJJJ-KKKKK",
      "LLLLL-MMMMM",
      "NNNNN-PPPPP",
      "QQQQQ-RRRRR"
    ];
    const { wrapper, auth } = mountWithStore(MfaSecurityCard, {
      patchAuth: {
        loggedIn: true,
        userId: "u-1",
        user: { uid: "u-1", email: "user@tzuchi.org.tw" }
      }
    });

    mockStartTotpEnrollment.mockResolvedValueOnce({
      totpSecret: { secretKey: "JBSWY3DPEHPK3PXP" },
      secretKey: "JBSWY3DPEHPK3PXP",
      qrCodeUri: "otpauth://totp/Longecho:user@tzuchi.org.tw?secret=JBSWY3DPEHPK3PXP&issuer=Longecho",
      accountName: "user@tzuchi.org.tw"
    });
    mockCompleteTotpEnrollment.mockImplementationOnce(async () => {
      auth.mfaStatus = {
        enabled: true,
        enrolledFactors: [{ uid: "totp-factor-1", factorId: "totp", displayName: "Authenticator App" }],
        remainingBackupCodes: 8,
        totalBackupCodes: 8,
        loaded: true
      };
      return { enrollmentId: "totp-factor-1" };
    });
    mockGenerateMfaBackupCodes.mockResolvedValueOnce({ codes: backupCodes, totalCount: 8, remainingCount: 8 });

    await flushPromises();
    expect(wrapper.find("[data-test='mfa-status-disabled']").exists()).toBe(true);

    await wrapper.find("[data-test='mfa-start-enroll-btn']").trigger("click");
    await flushPromises();

    expect(wrapper.find("[data-test='mfa-qr-code'] svg").exists()).toBe(true);
    expect(wrapper.find("[data-test='mfa-manual-secret']").text()).toContain("JBSW Y3DP EHPK 3PXP");

    await wrapper.find("input[name='mfaEnrollCode']").setValue("123456");
    await wrapper.find("[data-test='mfa-state-verify'] form").trigger("submit.prevent");
    await flushPromises();

    expect(mockCompleteTotpEnrollment).toHaveBeenCalledWith(
      expect.objectContaining({ code: "123456" })
    );
    expect(mockGenerateMfaBackupCodes).toHaveBeenCalledWith({
      enrollmentId: "totp-factor-1",
      regenerate: false
    });

    const codeItems = wrapper.findAll("[data-test='mfa-backup-code-item']");
    expect(codeItems).toHaveLength(8);
    expect(codeItems[0].text()).toBe("AAAAA-BBBBB");

    // Finish button stays disabled until user acknowledges saving recovery codes
    const finishBtn = () => wrapper.find("[data-test='mfa-finish-enroll-btn']");
    expect(finishBtn().attributes("disabled")).toBeDefined();

    await wrapper.find("[data-test='mfa-ack-checkbox']").trigger("click");
    await flushPromises();
    expect(finishBtn().attributes("disabled")).toBeUndefined();

    await finishBtn().trigger("click");
    await flushPromises();

    expect(wrapper.find("[data-test='mfa-status-enabled']").exists()).toBe(true);
    expect(wrapper.find("[data-test='mfa-enrolled-summary']").exists()).toBe(true);
  });

  it("supports regenerating backup codes and disabling 2FA with confirmation", async () => {
    const { wrapper, auth } = mountWithStore(MfaSecurityCard, {
      patchAuth: {
        loggedIn: true,
        userId: "u-2",
        user: { uid: "u-2", email: "user2@tzuchi.org.tw" },
        mfaStatus: {
          enabled: true,
          enrolledFactors: [{ uid: "f-2", factorId: "totp", displayName: "1Password" }],
          remainingBackupCodes: 5,
          totalBackupCodes: 8,
          loaded: true
        }
      }
    });

    wrapper.vm.$q.dialog = vi.fn().mockImplementation(() => ({
      onOk: (cb) => {
        cb();
      }
    }));

    mockGenerateMfaBackupCodes.mockResolvedValueOnce({
      codes: ["11111-22222", "33333-44444", "55555-66666", "77777-88888", "99999-AAAAA", "BBBBB-CCCCC", "DDDDD-EEEEE", "FFFFF-GGGGG"]
    });
    await wrapper.find("[data-test='mfa-regenerate-codes-btn']").trigger("click");
    await flushPromises();
    expect(mockGenerateMfaBackupCodes).toHaveBeenCalledWith({
      enrollmentId: "f-2",
      regenerate: true
    });
    expect(wrapper.findAll("[data-test='mfa-backup-code-item']")).toHaveLength(8);

    // Acknowledge and disable
    await wrapper.find("[data-test='mfa-ack-checkbox']").trigger("click");
    await wrapper.find("[data-test='mfa-finish-enroll-btn']").trigger("click");
    await flushPromises();

    mockUnenrollTotpFactor.mockImplementationOnce(async () => {
      auth.mfaStatus = {
        enabled: false,
        enrolledFactors: [],
        remainingBackupCodes: 0,
        totalBackupCodes: 0,
        loaded: true
      };
      return [];
    });
    await wrapper.find("[data-test='mfa-disable-btn']").trigger("click");
    await flushPromises();
    expect(mockUnenrollTotpFactor).toHaveBeenCalledWith("f-2");
    expect(wrapper.find("[data-test='mfa-status-disabled']").exists()).toBe(true);
  });

  it("degrades safely when mfaTotp feature flag is disabled and localizes to zh-tw", () => {
    initFeatureFlags({ flags: { mfaTotp: { enabled: false } } });
    const disabled = mountWithStore(MfaSecurityCard, {
      patchAuth: { userId: "u-1" }
    }).wrapper;
    expect(disabled.find("[data-test='mfa-disabled-notice']").exists()).toBe(true);
    expect(disabled.find("[data-test='mfa-start-enroll-btn']").exists()).toBe(false);

    resetFeatureFlags();
    const zh = mountWithStore(MfaSecurityCard, {
      locale: "zh-tw",
      patchAuth: { userId: "u-1" }
    }).wrapper;
    expect(zh.text()).toContain("雙重驗證（2FA）");
    expect(zh.text()).toContain("啟用雙重驗證");
  });
});

describe("LoginRegister.vue MFA Challenge Gate (todo516)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("intercepts login when mfaChallenge is active and resolves TOTP or backup code", async () => {
    const { wrapper, auth } = mountWithStore(LoginRegister, {
      props: { tab: "login" }
    });

    expect(wrapper.find("[data-test='mfa-challenge-gate']").exists()).toBe(false);
    expect(wrapper.find("input[name='email']").exists()).toBe(true);

    auth.$patch({
      mfaChallenge: {
        hints: [{ uid: "totp-hint-1", factorId: "totp", displayName: "Google Authenticator" }],
        email: "member@tzuchi.org.tw",
        provider: "password"
      }
    });
    await flushPromises();

    expect(wrapper.find("[data-test='mfa-challenge-gate']").exists()).toBe(true);
    expect(wrapper.find("input[name='email']").exists()).toBe(false);

    mockResolveMfaWithTotp.mockResolvedValueOnce({ uid: "member-uid" });
    await wrapper.find("input[name='mfaTotpCode']").setValue("654321");
    await wrapper.find("[data-test='mfa-challenge-gate'] form").trigger("submit.prevent");
    await flushPromises();

    expect(mockResolveMfaWithTotp).toHaveBeenCalledWith({
      code: "654321",
      enrollmentId: "totp-hint-1"
    });
  });

  it("switches to backup recovery code mode, verifies one-time code, and supports cancellation", async () => {
    const { wrapper } = mountWithStore(LoginRegister, {
      props: { tab: "login" },
      patchAuth: {
        mfaChallenge: {
          hints: [{ uid: "totp-hint-1", factorId: "totp" }],
          email: "member@tzuchi.org.tw",
          provider: "password"
        }
      }
    });

    await wrapper.find("[data-test='mfa-switch-backup']").trigger("click");
    await flushPromises();

    expect(wrapper.find("input[name='mfaBackupCode']").exists()).toBe(true);

    mockResolveMfaWithBackupCode.mockResolvedValueOnce({
      user: { uid: "member-uid" },
      remainingCodes: 7
    });

    await wrapper.find("input[name='mfaBackupCode']").setValue("ABCD2-EFGH3");
    await wrapper.find("[data-test='mfa-challenge-gate'] form").trigger("submit.prevent");
    await flushPromises();

    expect(mockResolveMfaWithBackupCode).toHaveBeenCalledWith({
      backupCode: "ABCD2EFGH3",
      email: "member@tzuchi.org.tw",
      enrollmentId: "totp-hint-1"
    });
    expect(mockNotifyCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Recovery code accepted. You have 7 backup codes remaining."
      })
    );

    // Cancel returns back to the standard sign-in form
    await wrapper.find("[data-test='mfa-cancel-btn']").trigger("click");
    await flushPromises();
    expect(mockClearMfaChallenge).toHaveBeenCalled();
    expect(wrapper.find("[data-test='mfa-challenge-gate']").exists()).toBe(false);
    expect(wrapper.find("input[name='email']").exists()).toBe(true);
  });

  it("renders zh-tw localization for MFA challenge and keeps zero Chinese in en-us", () => {
    const { wrapper } = mountWithStore(LoginRegister, {
      props: { tab: "login" },
      locale: "zh-tw",
      patchAuth: {
        mfaChallenge: {
          hints: [{ uid: "totp-hint-1", factorId: "totp" }],
          email: "member@tzuchi.org.tw",
          provider: "password"
        }
      }
    });
    expect(wrapper.text()).toContain("雙重安全驗證");
    expect(wrapper.text()).toContain("改用備用救援碼");

    const enUs = fs.readFileSync(path.resolve(process.cwd(), "src/i18n/en-us/index.js"), "utf8");
    expect(/[\u4e00-\u9fff]/.test(enUs)).toBe(false);
  });

  it("denies all client read/write access to mfaBackupCodes, mfaRateLimits, and mfaAuditLogs in firestore.rules", () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    expect(rules).toMatch(/match \/mfaBackupCodes\/\{userId\}\s*\{\s*allow read, write: if false;\s*\}/);
    expect(rules).toMatch(/match \/mfaRateLimits\/\{bucketId\}\s*\{\s*allow read, write: if false;\s*\}/);
    expect(rules).toMatch(/match \/mfaAuditLogs\/\{logId\}\s*\{\s*allow read, write: if false;\s*\}/);
  });
});
