import js from "@eslint/js";
import pluginVue from "eslint-plugin-vue";
import globals from "globals";

const FIRESTORE_IMPORT_RESTRICTION = {
  paths: [
    {
      name: "firebase/firestore",
      message:
        "Import domain repositories from '@/repositories' instead of importing 'firebase/firestore' directly."
    }
  ]
};

export default [
  {
    ignores: ["dist/**", ".quasar/**", "src-pwa/node_modules/**", "functions/**"]
  },
  js.configs.recommended,
  ...pluginVue.configs["flat/essential"],
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.browser,
        process: "readonly"
      }
    },
    rules: {
      // Legacy code style; keep the signal focused on real problems.
      "no-unused-vars": "off",
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-empty-pattern": "off",
      "no-prototype-builtins": "off",
      "no-unreachable": "off",
      "no-case-declarations": "off",
      "no-useless-escape": "off",
      "vue/multi-word-component-names": "off",
      "vue/no-unused-components": "off",
      // Pre-existing patterns, flagged for follow-up rather than failing lint.
      "no-redeclare": "warn",
      "no-fallthrough": "warn",
      "no-constant-condition": "warn",
      "no-constant-binary-expression": "warn",
      "no-useless-assignment": "warn",
      "vue/return-in-computed-property": "warn",
      "vue/no-mutating-props": "warn",
      "vue/no-side-effects-in-computed-properties": "warn",
      "vue/no-computed-properties-in-data": "warn"
    }
  },
  {
    files: ["src/workers/**"],
    languageOptions: { globals: { ...globals.worker } }
  },
  {
    files: ["src/utils/logger.js", "**/*.test.js", "test/**"],
    rules: { "no-console": "off" }
  },
  {
    // Legacy debt: these files predate the no-console rule. Migrate them to
    // src/utils/logger.js and delete them from this list; everything else is an error.
    files: [
      "src/api/idb.js",
      "src/boot/firebase.js",
      "src/components/Actions/ActionSummary.vue",
      "src/components/Actions/Relationships/AddActionRelationship.vue",
      "src/components/Actions/UnprioritizedActionsList.vue",
      "src/components/Charts/ActionSimCharts.vue",
      "src/components/Impacts/AddEditImpact.vue",
      "src/components/Model/Modals/DeleteNode.vue",
      "src/layouts/Layout.vue",
      "src/pages/PageBulkUpdateNodes.vue",
      "src/store/store-actions.js",
      "src/store/store-calculator.js",
      "src/store/store-model.js",
      "src/utils/util-calculateGraphLevels.js",
      "src/utils/util-shards.js",
      "src/utils/util-stripTags.js",
      "src/workers/calcWorker.js",
      "src/workers/calc/**"
    ],
    rules: { "no-console": "warn" }
  },
  {
    // Design Pattern 3 (todo472): Isolate Firestore access behind src/repositories/.
    files: [
      "src/components/**/*.{js,vue}",
      "src/pages/**/*.{js,vue}",
      "src/layouts/**/*.{js,vue}",
      "src/store/**/*.js"
    ],
    rules: {
      "no-restricted-imports": ["error", FIRESTORE_IMPORT_RESTRICTION]
    }
  },
  {
    // Legacy debt: stores/components/pages not yet migrated to src/repositories/.
    // Migrate each file to a domain repository and delete it from this list.
    files: [
      "src/store/firestore-bind.js",
      "src/store/store-actions.js",
      "src/store/store-adHocDocs.js",
      "src/store/store-auth.js",
      "src/store/store-members.js",
      "src/store/store-model.js",
      "src/store/store-users.js",
      "src/components/Model/GettingStarted.vue",
      "src/components/Model/Modals/DraftModelDialog.vue",
      "src/pages/PageModelDossier.vue",
      "src/pages/PageOrgAi.vue"
    ],
    rules: {
      "no-restricted-imports": ["warn", FIRESTORE_IMPORT_RESTRICTION]
    }
  }
];
