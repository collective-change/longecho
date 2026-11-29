import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import fs from "node:fs";
import path from "node:path";
import messages from "@/i18n";
import { isPublicPath } from "@/router/public-paths";
import { getOperatorName } from "@/utils/operator";

// A plain wrapper: vitest spies re-throw rejections they observe, which would fail the test.
const impl = { fn: null, calls: 0 };
const callable = (...args) => {
  impl.calls++;
  return impl.fn(...args);
};
callable.mockReset = () => { impl.fn = null; impl.calls = 0; };
callable.mockResolvedValue = value => { impl.fn = async () => value; };
callable.mockRejectedValue = err => { impl.fn = async () => { throw err; }; };
vi.mock("firebase/functions", () => ({ httpsCallable: () => callable }));
vi.mock("@/boot/firebase", () => ({ firebaseFunctions: {} }));

import PageComplaints from "@/pages/PageComplaints.vue";
import PageComplaintsRegister from "@/pages/PageComplaintsRegister.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountPage(Component) {
  return mount(Component, {
    global: {
      plugins: [
        [Quasar, { components }],
        createI18n({ legacy: true, locale: "en-us", messages })
      ],
      stubs: {
        "q-page": { template: "<div><slot /></div>" },
        "router-link": { template: "<a :href='$attrs.to'><slot /></a>" }
      }
    }
  });
}

beforeEach(() => callable.mockReset());

describe("MIPA-63 complaints page and form", () => {
  it("is public without signing in", () => {
    expect(isPublicPath("/complaints")).toBe(true);
    expect(isPublicPath("/complaints/register")).toBe(true);
    expect(isPublicPath("/complaints/receipt/CMP-20261129-AB12CD34")).toBe(true);
  });

  it("reads the operator name from configuration only", () => {
    expect(getOperatorName({ VITE_OPERATOR_NAME: " Example Operator " })).toBe("Example Operator");
    expect(getOperatorName({})).toBe("the operator of this site");
  });

  it("no source file under src/ hardcodes the operator's name", () => {
    const walk = dir =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
      );
    const hits = walk("src").filter(f => /Ted Hwang/i.test(fs.readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });

  it("shows the policy text and all form fields, with no internal review notes", () => {
    const wrapper = mountPage(PageComplaints);
    const text = wrapper.text();
    expect(text).toContain("Complaints and Corrections");
    expect(text).toContain("Draft, last updated");
    expect(text).toContain("3 working days");
    expect(text).toContain("20 working days");
    expect(text).not.toMatch(/review note|decision \d/i);
    expect(wrapper.findAll("textarea").length).toBe(3);
    expect(wrapper.findAll("input[type=text]").length).toBeGreaterThanOrEqual(3);
  });

  it("submits and shows the reference number and permalink", async () => {
    callable.mockResolvedValue({
      data: { ref: "CMP-20261129-AB12CD34", permalink: "/complaints/receipt/CMP-20261129-AB12CD34?k=abc" }
    });
    const wrapper = mountPage(PageComplaints);
    await wrapper.vm.submit();
    await flushPromises();
    expect(impl.calls).toBe(1);
    expect(wrapper.find("[data-test=receipt-ref]").text()).toBe("CMP-20261129-AB12CD34");
    expect(wrapper.find("[data-test=receipt-link]").text()).toContain("/complaints/receipt/CMP-20261129-AB12CD34?k=abc");
  });

  it("explains a rate limit", async () => {
    callable.mockRejectedValue(Object.assign(new Error("rate"), { code: "functions/resource-exhausted" }));
    const wrapper = mountPage(PageComplaints);
    await wrapper.vm.submit();
    await flushPromises();
    expect(wrapper.text()).toContain("Too many submissions");
  });

  it("the public register lists only what the server returns", async () => {
    callable.mockResolvedValue({
      data: { rows: [{ ref: "CMP-1", date: "2026-11-30", record: "Rec", category: "error", outcome: "corrected" }] }
    });
    const wrapper = mountPage(PageComplaintsRegister);
    await flushPromises();
    expect(wrapper.text()).toContain("corrected");
    expect(wrapper.text()).toContain("2026-11-30");
  });

  it("security rules deny all client access to complaints", () => {
    const rules = fs.readFileSync("firestore.rules", "utf8");
    expect(rules).toMatch(/match \/complaints\/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  });
});
