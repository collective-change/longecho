const routes = [
  {
    path: "/",
    component: () => import("@/layouts/Layout.vue"),
    children: [
      { path: "", component: () => import("@/pages/PageProject.vue") },
      { path: "/orgs", name: "orgs", component: () => import("@/pages/PageOrgs.vue") },
      { path: "/about", name: "about", component: () => import("@/pages/PageProject.vue") },
      { path: "/landing", name: "landing", component: () => import("@/pages/PageLanding.vue") },
      { path: "/playground", name: "playground", component: () => import("@/pages/PagePlayground.vue") },
      //{ path: "/teams", component: () => import("@/pages/PageTeams.vue") },
      //{ path: "/todo", component: () => import("@/pages/PageTodo.vue") },
      { path: "/settings", component: () => import("@/pages/PageSettings.vue") },
      { path: "/settings/help", component: () => import("@/pages/PageHelp.vue") },
      { path: "/help", redirect: "/settings/help" },
      { path: "/auth", component: () => import("@/pages/PageAuth.vue") },
      {
        path: "/auth/reset-password",
        name: "reset-password",
        component: () => import("@/pages/ResetPassword.vue")
      },
      { path: "/privacy", component: () => import("@/pages/PagePrivacy.vue") },
      { path: "/instrumentation", component: () => import("@/pages/PageInstrumentation.vue") },
      { path: "/terms", component: () => import("@/pages/PageTerms.vue") },
      { path: "/complaints", name: "complaints", component: () => import("@/pages/PageComplaints.vue") },
      { path: "/complaints/register", name: "complaints-register", component: () => import("@/pages/PageComplaintsRegister.vue") },
      { path: "/complaints/receipt/:ref", name: "complaint-receipt", component: () => import("@/pages/PageComplaintReceipt.vue") },
      { path: "/support/lookup/:token?", name: "complaint-status", component: () => import("@/pages/PageComplaintStatus.vue") },
      {
        path: "/m/:modelId",
        name: "public-dossier",
        component: () => import("@/pages/PageModelDossier.vue")
      },
      {
        path: "/share/:token",
        name: "decision-share",
        component: () => import("@/pages/PageDecisionShare.vue")
      },
      {
        path: "/reader/model",
        name: "model-reader-entry",
        component: () => import("@/pages/PageModelReaderEntry.vue")
      },
      {
        path: "/records/:recordId",
        name: "register-record",
        component: () => import("@/pages/PageRegisterRecord.vue")
      },
      {
        path: "/coverage",
        name: "mission-coverage",
        component: () => import("@/pages/PageRegisterRecord.vue")
      },
      {
        path: "/placeholder",
        component: () => import("@/pages/PagePlaceholder.vue")
      },
      {
        path: "/org/:orgNameSlug/model/:orgId/:modelId",
        name: "model",
        component: () => import("@/pages/PageModel.vue")
      },
      {
        path: "/org/:orgNameSlug/model/:orgId/:modelId/:nodeId",
        name: "model-node",
        component: () => import("@/pages/PageModel.vue")
      },
      {
        path: "/org/:orgNameSlug/model-bulk-update-nodes/:orgId/:modelId",
        name: "bulkUpdateNodes",
        component: () => import("@/pages/PageBulkUpdateNodes.vue")
      },
      {
        path: "/org/:orgNameSlug/ideate/tensions/:orgId",
        name: "tensions",
        component: () => import("@/pages/PageTensions.vue")
      },
      {
        path: "/org/:orgNameSlug/ideate/actions/:orgId",
        name: "actions",
        component: () => import("@/pages/PageActions.vue")
      },
      {
        path: "/org/:orgNameSlug/organization/members/:orgId",
        name: "members",
        component: () => import("@/pages/PageOrgMembers.vue")
      },
      {
        path: "/org/:orgNameSlug/organization/ai/:orgId",
        name: "ai-settings",
        component: () => import("@/pages/PageOrgAi.vue")
      },
      {
        path: "/org/:orgNameSlug/achieve/my-todo/:orgId",
        name: "my-todo",
        component: () => import("@/pages/PageMyTodo.vue")
      },
      {
        path: "/org/:orgNameSlug/action-details/:orgId/:actionId",
        name: "actionDetails",
        component: () => import("@/pages/PageActionDetails.vue")
      }
    ]
  }
];

// Always leave this as last one
routes.push({
  path: "/:catchAll(.*)*",
  component: () => import("@/pages/Error404.vue")
});

export default routes;
