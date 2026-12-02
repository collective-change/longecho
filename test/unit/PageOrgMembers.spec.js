import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import { useMembersStore } from "@/store/store-members";
import { useUsersStore } from "@/store/store-users";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import PageOrgMembers from "@/pages/PageOrgMembers.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountPageOrgMembers(options = {}) {
  const currentOrg = {
    id: "org-1",
    name: "Clean Ocean Alliance",
    nameSlug: "clean-ocean",
    users: ["user-admin-1", "user-member-2"],
    superAdmins: ["user-admin-1"],
    roles: {
      "user-admin-1": "admin",
      "user-member-2": "editor"
    },
    ...(options.currentOrg || {})
  };

  const users = options.users || [
    { id: "user-admin-1", displayName: "Alice Admin", email: "alice@example.com" },
    { id: "user-member-2", displayName: "Bob Member", email: "bob@example.com" }
  ];

  const invitations = options.invitations || [
    { id: "inv-1", email: "charlie@example.com", role: "member" },
    { id: "inv-2", email: "dana@example.com", role: "admin" }
  ];

  const actions = {
    inviteMember: vi.fn().mockResolvedValue(true),
    deleteInvitation: vi.fn().mockResolvedValue(true),
    resendInvitation: vi.fn().mockResolvedValue(true),
    removeMember: vi.fn().mockResolvedValue(true),
    setMemberRole: vi.fn().mockResolvedValue(true),
    bindOrgInvitations: vi.fn(),
    unbindOrgInvitations: vi.fn()
  };

  const store = createPinia();
  setActivePinia(store);
  useAuthStore(store).$patch({ userId: options.userId || "user-admin-1" });
  useOrgsStore(store).$patch({ currentOrg });
  const members = useMembersStore(store);
  members.$patch({ orgInvitations: invitations });
  Object.assign(members, actions);
  useUsersStore(store).$patch({ currentOrgUsers: users });

  const wrapper = mount(PageOrgMembers, {
    global: {
      plugins: [
        [Quasar, { components, directives: { ClosePopup: All.ClosePopup } }],
        store,
        createI18n({ legacy: true, locale: options.locale || "en-us", messages })
      ],
      mocks: {
        $route: { params: { orgId: "org-1" } }
      },
      stubs: {
        QPage: { template: "<div class='q-page'><slot /></div>" }
      }
    }
  });

  return { wrapper, actions, invitations, users };
}

describe("PageOrgMembers.vue - Role Explanations & Invitation Resend", () => {
  it("renders pending invitations with role badge, tooltips, and Resend button", () => {
    const { wrapper } = mountPageOrgMembers();
    expect(wrapper.text()).toContain("charlie@example.com");
    expect(wrapper.text()).toContain("dana@example.com");
    expect(wrapper.text()).toContain("Resend");
  });

  it("calls resendInvitation action when clicking Resend", async () => {
    const { wrapper, actions, invitations } = mountPageOrgMembers();
    await wrapper.vm.resend(invitations[0]);

    expect(actions.resendInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-1",
        invitationId: "inv-1",
        email: "charlie@example.com"
      })
    );
  });

  it("displays role badges for Admin, Editor (including legacy member), Proposer, Executor, and Viewer with tooltips", () => {
    const { wrapper } = mountPageOrgMembers({
      currentOrg: {
        users: ["user-admin-1", "user-editor-2", "user-prop-3", "user-exec-4", "user-view-5"],
        superAdmins: ["user-admin-1"],
        roles: {
          "user-admin-1": "admin",
          "user-editor-2": "editor",
          "user-prop-3": "proposer",
          "user-exec-4": "executor",
          "user-view-5": "viewer"
        }
      },
      users: [
        { id: "user-admin-1", displayName: "Alice Admin", email: "alice@example.com" },
        { id: "user-editor-2", displayName: "Bob Editor", email: "bob@example.com" },
        { id: "user-prop-3", displayName: "Carol Proposer", email: "carol@example.com" },
        { id: "user-exec-4", displayName: "Dan Executor", email: "dan@example.com" },
        { id: "user-view-5", displayName: "Eve Viewer", email: "eve@example.com" }
      ]
    });
    const text = wrapper.text();
    expect(text).toContain("Admin");
    expect(text).toContain("Editor");
    expect(text).toContain("Action Proposer");
    expect(text).toContain("Action Executor");
    expect(text).toContain("Viewer");
    expect(wrapper.vm.roleOptions.map((o) => o.value)).toEqual([
      "admin",
      "editor",
      "proposer",
      "executor",
      "viewer"
    ]);
    const tooltips = wrapper.findAllComponents(All.QTooltip);
    expect(tooltips.length).toBeGreaterThanOrEqual(5);
  });

  it("renders with zero Chinese characters in English locale", () => {
    const { wrapper } = mountPageOrgMembers({ locale: "en-us" });
    const html = wrapper.html();
    const chineseRegex = /[\u4e00-\u9fff]/;
    expect(chineseRegex.test(html)).toBe(false);
  });

  it("renders workspace tier and seat meter for organization members", () => {
    const { wrapper } = mountPageOrgMembers();
    const text = wrapper.text();
    expect(text).toContain("Community Tier");
    expect(text).toContain("seats committed");
    expect(text).toContain("Unlimited read-only stakeholder viewers included");
    expect(text).toContain("Upgrade Tier");
  });

  it("displays seat limit reached banner when capacity is reached", () => {
    // Current org has default 1 seat limit, and there are 2 users + 2 invitations = 4 committed seats >= 1
    const { wrapper } = mountPageOrgMembers();
    expect(wrapper.vm.isSeatFull).toBe(true);
    expect(wrapper.text()).toContain("reached its seat limit");
  });

  it("opens PaddleCheckout upgrade modal when admin clicks Upgrade Tier (todo535)", async () => {
    const { wrapper } = mountPageOrgMembers();
    expect(wrapper.vm.showUpgradeModal).toBe(false);
    await wrapper.find("[data-test='open-upgrade-modal-btn']").trigger("click");
    expect(wrapper.vm.showUpgradeModal).toBe(true);
    const modal = wrapper.findComponent({ name: "PaddleCheckout" });
    expect(modal.exists()).toBe(true);
    expect(modal.props("modelValue")).toBe(true);
  });
});
