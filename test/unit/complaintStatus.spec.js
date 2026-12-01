import { describe, it, expect } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import { isPublicPath } from "@/router/public-paths";
import { lookupComplaintStatus } from "@/utils/complaintStatus";
import PageComplaintStatus from "@/pages/PageComplaintStatus.vue";
import fs from "node:fs";

const { Quasar } = All;
const components = Object.fromEntries(Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function"));
function mountPage(token) {
  return mount(PageComplaintStatus, {
    global: {
      plugins: [[Quasar, { components }], createI18n({ legacy: true, locale: "en-us", messages })],
      mocks: { $route: { params: token ? { token } : {} } },
      stubs: { "q-page": { template: "<div><slot /></div>" } }
    }
  });
}

describe("complaint status lookup", () => {
  it("is public and routed", () => {
    expect(isPublicPath("/support/lookup")).toBe(true);
    expect(isPublicPath("/support/lookup/ABC")).toBe(true);
    expect(fs.readFileSync("src/router/routes.js", "utf8")).toContain("PageComplaintStatus.vue");
  });
  it("looks up sample tokens case-insensitively", async () => {
    const r = await lookupComplaintStatus("  mipa63-sample-resolved ");
    expect(r.status).toBe("resolved");
  });
  it("returns null for unknown, empty and failing fetchers", async () => {
    expect(await lookupComplaintStatus("nope")).toBeNull();
    expect(await lookupComplaintStatus("")).toBeNull();
    expect(await lookupComplaintStatus("X", { fetcher: async () => { throw new Error("x"); } })).toBeNull();
  });
  it("uses a fetcher for real tokens", async () => {
    const r = await lookupComplaintStatus("x1", { fetcher: async () => ({ status: "received" }) });
    expect(r.status).toBe("received");
  });
  it("renders status for submitted token", async () => {
    const w = mountPage();
    await w.find("[data-test=token-input]").setValue("MIPA63-SAMPLE-INVESTIGATING");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(w.find("[data-test=status]").text()).toBe("Investigating");
    expect(w.find("[data-test=note]").text()).toContain("looking into");
    expect(w.find("[data-test=updated]").text()).toContain("2026-11-22");
  });
  it("prefills from route token", async () => {
    const w = mountPage("MIPA63-SAMPLE-RECEIVED");
    await flushPromises();
    expect(w.find("[data-test=status]").text()).toBe("Received");
  });
  it("shows not-found", async () => {
    const w = mountPage();
    await w.find("[data-test=token-input]").setValue("bogus");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(w.find("[data-test=not-found]").exists()).toBe(true);
    expect(w.find("[data-test=result]").exists()).toBe(false);
  });
});
