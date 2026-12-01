import { LocalStorage } from "quasar";
import { isPublicPath } from "@/router/public-paths";
import { productHostRedirect } from "@/router/product-host";

export default ({ router }) => {
  router.beforeEach(to => {
    // Route legacy Firebase reset links targeting /auth directly to /auth/reset-password.
    if (to.path === "/auth" && to.query?.mode === "resetPassword" && to.query?.oobCode) {
      return { path: "/auth/reset-password", query: to.query };
    }
    const loggedIn = LocalStorage.getItem("loggedIn");
    // On longecho.app the apex is the product, not a landing page.
    const hostname = typeof window !== "undefined" ? window.location.hostname : "";
    const productRedirect = productHostRedirect(hostname, to.path, loggedIn);
    if (productRedirect) return productRedirect;
    if (!loggedIn && !isPublicPath(to.path)) {
      return "/auth";
    }
    if (loggedIn && (to.path === "/" || to.path === "/auth")) {
      return "/orgs";
    }
  });
};
