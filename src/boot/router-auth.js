import { LocalStorage } from "quasar";
import { isPublicPath } from "@/router/public-paths";
import { productHostRedirect } from "@/router/product-host";

export default ({ router }) => {
  router.beforeEach(to => {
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
