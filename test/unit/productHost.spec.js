import { describe, it, expect } from "vitest";
import {
  isProductHost,
  isMarketingHost,
  isRetiredHost,
  productHostRedirect
} from "@/router/product-host";

describe("product host routing (longecho.app apex)", () => {
  it("recognises only the apex of longecho.app", () => {
    expect(isProductHost("longecho.app")).toBe(true);
    expect(isProductHost("LongEcho.app")).toBe(true);
    expect(isProductHost("www.longecho.app")).toBe(false);
    expect(isProductHost("app.longecho.app")).toBe(false);
    expect(isProductHost("collective-change.org")).toBe(false);
    expect(isProductHost(undefined)).toBe(false);
  });

  it("classifies www.longecho.app as marketing and app.longecho.app as retired (todo631)", () => {
    expect(isMarketingHost("www.longecho.app")).toBe(true);
    expect(isMarketingHost("WWW.LONGECHO.APP")).toBe(true);
    expect(isMarketingHost("longecho.app")).toBe(false);
    expect(isRetiredHost("app.longecho.app")).toBe(true);
    expect(isRetiredHost("APP.LONGECHO.APP")).toBe(true);
    expect(isRetiredHost("longecho.app")).toBe(false);
  });

  it("sends the apex front page into the product", () => {
    expect(productHostRedirect("longecho.app", "/", false)).toBe("/auth");
    expect(productHostRedirect("longecho.app", "/about", false)).toBe("/auth");
    expect(productHostRedirect("longecho.app", "/", true)).toBe("/orgs");
    expect(productHostRedirect("longecho.app", "/about", true)).toBe("/orgs");
  });

  it("leaves other paths and other hosts alone", () => {
    expect(productHostRedirect("longecho.app", "/privacy", false)).toBeNull();
    expect(productHostRedirect("longecho.app", "/m/abc", false)).toBeNull();
    expect(productHostRedirect("www.longecho.app", "/", false)).toBeNull();
    expect(productHostRedirect("app.longecho.app", "/", false)).toBeNull();
    expect(productHostRedirect("collective-change.org", "/", false)).toBeNull();
    expect(productHostRedirect("localhost", "/about", false)).toBeNull();
  });
});
