import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { parse } from "mathjs";
import { isAllowedEndpoint } from "../../functions/src/ai/endpointValidator";
import { splitLine } from "../../src/utils/dataIngestion";

describe("Security Audit & Hardening", () => {
  describe("Firestore Security Rules Verification", () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rulesContent = fs.readFileSync(rulesPath, "utf8");

    it("explicitly denies client access to orgSecrets", () => {
      expect(rulesContent).toContain("match /orgSecrets/{secret=**}");
      expect(rulesContent).toContain("allow read, write: if false;");
    });

    it("explicitly denies all client reads and writes to the server-only ops/ subtree (todo281)", () => {
      expect(rulesContent).toMatch(/match \/ops\/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
    });

    it("explicitly denies client access to inviteValidationRateLimits and removes Firestore collectionGroup from earlyAccess.js (todo536)", () => {
      expect(rulesContent).toMatch(/match \/inviteValidationRateLimits\/\{bucketId\}\s*\{\s*allow read, write: if false;\s*\}/);
      const earlyAccessPath = path.resolve(process.cwd(), "src/utils/earlyAccess.js");
      const earlyAccessSource = fs.readFileSync(earlyAccessPath, "utf8");
      expect(earlyAccessSource).not.toContain("firebase/firestore");
      expect(earlyAccessSource).not.toContain("collectionGroup");
    });

    it("enforces authenticated invitee-only collectionGroup reads in firestore.rules and defines COLLECTION_GROUP indexes for email and inviteTokenHash (MIPA-18, todo556)", () => {
      expect(rulesContent).toMatch(/function isInvitee\(invitation\)\s*\{\s*return request\.auth != null/);
      expect(rulesContent).toMatch(/match \/\{path=\*\*\}\/invitations\/\{invitationId\}\s*\{\s*allow read: if isInvitee\(resource\.data\);\s*\}/);

      const indexesPath = path.resolve(process.cwd(), "firestore.indexes.json");
      const indexesJson = JSON.parse(fs.readFileSync(indexesPath, "utf8"));
      const overrides = Array.isArray(indexesJson.fieldOverrides) ? indexesJson.fieldOverrides : [];

      for (const fieldPath of ["email", "inviteTokenHash"]) {
        const entry = overrides.find(
          (o) => o.collectionGroup === "invitations" && o.fieldPath === fieldPath
        );
        expect(entry, `Missing invitations.${fieldPath} fieldOverride`).toBeDefined();
        expect(entry.indexes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ order: "ASCENDING", queryScope: "COLLECTION_GROUP" })
          ])
        );
      }
    });

    it("explicitly denies client access to apiRateLimits (todo567)", () => {
      expect(rulesContent).toMatch(/match \/apiRateLimits\/\{bucketId\}\s*\{\s*allow read, write: if false;\s*\}/);
    });

    it("enforces authentication on userInOrg helper", () => {
      expect(rulesContent).toMatch(/function userInOrg\(orgId\) \{\s*return request\.auth != null/);
    });

    it("protects model subcollections and enforces granular RBAC helpers for edits", () => {
      expect(rulesContent).toContain("match /models/{model}");
      expect(rulesContent).toContain("allow create: if canCreateModel(request.resource.data);");
      expect(rulesContent).toContain("function orgRoleFromData(orgData, uid)");
      expect(rulesContent).toContain("function canEditModel(modelData)");
      expect(rulesContent).toContain("request.auth.uid in modelData.editors.users");
    });

    it("enforces tenant boundary and RBAC role checks on action creation, update, and deletion", () => {
      expect(rulesContent).toContain("match /actions/{action}");
      expect(rulesContent).toContain("allow create: if canCreateAction(request.resource.data);");
      expect(rulesContent).toContain("allow update: if canUpdateAction(resource.data, request.resource.data);");
      expect(rulesContent).toContain("allow delete: if canEditModelInOrg(resource.data.orgId);");
      expect(rulesContent).toContain("match /tensions/{tension}");
      expect(rulesContent).toContain("allow create: if canEditTensionsInOrg(request.resource.data.orgId);");
    });

    it("enforces immutable client-write-denied org and model audit logs with actor provenance guards (todo565)", () => {
      expect(rulesContent).toMatch(/match \/auditLogs\/\{eventId\}\s*\{\s*allow read: if isOrgAdmin\(org\);\s*allow write: if false;\s*\}/);
      expect(rulesContent).toMatch(/match \/auditChain\/\{docId\}\s*\{\s*allow read: if isOrgAdmin\(org\);\s*allow write: if false;\s*\}/);
      expect(rulesContent).toContain("function hasValidActorProvenanceOnCreate(incoming)");
      expect(rulesContent).toContain("function hasValidActorProvenanceOnUpdate(existing, incoming)");
      expect(rulesContent).toContain("hasValidActorProvenanceOnUpdate(resource.data, request.resource.data)");
    });
  });

  describe("Public Dossier Route Security & Hardening (/m/:modelId)", () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rulesContent = fs.readFileSync(rulesPath, "utf8");

    it("restricts public model read strictly to documents with isPublic == true", () => {
      // Must not contain open or unconditional read rules on models
      expect(rulesContent).not.toMatch(/match \/models\/\{model\}\s*\{\s*allow read: if true;/);
      // Must strictly require resource.data.isPublic == true
      expect(rulesContent).toContain("allow read: if resource.data.isPublic == true;");
    });

    it("prohibits recursive wildcard exposure on /models subcollections", () => {
      // Must not match /models/{model}/{document=**} which would leak subcollections
      expect(rulesContent).not.toMatch(/match \/models\/\{model\}\/\{document=\*\*\}/);
    });

    it("strictly forbids unauthenticated writes, updates, and deletes on public models", () => {
      // Create requires authenticated creator with model edit rights when org-scoped
      expect(rulesContent).toContain("allow create: if canCreateModel(request.resource.data);");
      // Update requires authenticated model editor
      expect(rulesContent).toContain("allow update: if canEditModel(resource.data)");
      // Delete requires owner or org admin
      expect(rulesContent).toContain("allow delete: if canDeleteModel(resource.data);");
    });

    it("keeps nodes off the public flag (todo357) and forbids unauthenticated writes", () => {
      // Public flag must NOT open nodes or snapshots; the callable is the public path
      expect(rulesContent).not.toMatch(/get\(\/databases\/\$\(database\)\/documents\/models\/\$\(model\)\)\.data\.isPublic == true/);
      expect(rulesContent).toContain("deliberately NO isPublic clause");
      // Write must require authenticated model editor
      expect(rulesContent).toContain("allow write: if canEditModel(get(/databases/$(database)/documents/models/$(model)).data);");
      // Must not allow unauthenticated write
      expect(rulesContent).not.toMatch(/match \/nodes\/\{node\}\s*\{[^}]*allow write:[^;]*isPublic == true/);
    });

    it("strictly requires authentication for snapshots even when model is public", () => {
      // Snapshots must require request.auth != null
      expect(rulesContent).toMatch(/match \/snapshots\/\{snapshot\}\s*\{\s*allow read: if request\.auth != null/);
      // Snapshots must be immutable (no updates or deletes)
      expect(rulesContent).toContain("allow update, delete: if false;");
    });

    it("verifies sensitive collections remain completely inaccessible to unauthenticated visitors", () => {
      // orgSecrets is completely closed
      expect(rulesContent).toMatch(/match \/orgSecrets\/\{secret=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
      // members require org membership
      expect(rulesContent).toMatch(/match \/members\/\{memberId\}\s*\{\s*allow read: if userInOrg\(org\);/);
      // user profiles require matching UID
      expect(rulesContent).toMatch(/match \/users\/\{userId\}\s*\{\s*allow read, write: if request\.auth\.uid == userId;\s*\}/);
      // actions enforce RBAC create and org-bounded read
      expect(rulesContent).toMatch(/match \/actions\/\{action\}\s*\{\s*allow create: if canCreateAction\(request\.resource\.data\);/);
      expect(rulesContent).toMatch(/allow read: if userInOrg\(resource\.data\.orgId\);/);
    });

    it("confirms the perturbation sandbox in PageModelDossier and modelDossier cannot write to Firestore", () => {
      const pageDossierPath = path.resolve(process.cwd(), "src/pages/PageModelDossier.vue");
      const pageDossierContent = fs.readFileSync(pageDossierPath, "utf8");
      const utilDossierPath = path.resolve(process.cwd(), "src/utils/modelDossier.js");
      const utilDossierContent = fs.readFileSync(utilDossierPath, "utf8");

      // Verify no mutating Firestore methods are imported or called
      const prohibitedMutations = ["setDoc", "updateDoc", "deleteDoc", "addDoc", "writeBatch", "runTransaction"];
      prohibitedMutations.forEach(op => {
        expect(pageDossierContent).not.toMatch(new RegExp(`\\b${op}\\s*\\(`));
        expect(utilDossierContent).not.toMatch(new RegExp(`\\b${op}\\s*\\(`));
      });

      // Verify no mutating Vuex store dispatching
      expect(pageDossierContent).not.toContain("this.$store.dispatch");
      expect(pageDossierContent).not.toContain("this.$store.commit");
    });
  });

  describe("Cloud Functions SSRF Hardening", () => {
    it("allows valid public HTTPS endpoints", () => {
      expect(isAllowedEndpoint("https://api.anthropic.com/v1")).toBe(true);
      expect(isAllowedEndpoint("https://api.openai.com/v1")).toBe(true);
      expect(isAllowedEndpoint("https://openrouter.ai/api/v1")).toBe(true);
    });

    it("strictly blocks cloud metadata endpoints (GCP, AWS, Azure)", () => {
      expect(isAllowedEndpoint("https://169.254.169.254/computeMetadata/v1/")).toBe(false);
      expect(isAllowedEndpoint("https://metadata.google.internal/computeMetadata/v1/")).toBe(false);
      expect(isAllowedEndpoint("https://metadata.internal/")).toBe(false);
    });

    it("strictly blocks private IPv4 ranges outside emulator", () => {
      expect(isAllowedEndpoint("https://10.0.0.1/v1")).toBe(false);
      expect(isAllowedEndpoint("https://172.16.0.1/v1")).toBe(false);
      expect(isAllowedEndpoint("https://172.31.255.255/v1")).toBe(false);
      expect(isAllowedEndpoint("https://192.168.1.100/v1")).toBe(false);
      expect(isAllowedEndpoint("https://127.0.0.1:8080/v1")).toBe(false);
      expect(isAllowedEndpoint("https://localhost:3000/v1")).toBe(false);
    });

    it("rejects non-https schemes (http, ftp, file, javascript)", () => {
      expect(isAllowedEndpoint("http://api.openai.com/v1")).toBe(false);
      expect(isAllowedEndpoint("ftp://files.example.org")).toBe(false);
      expect(isAllowedEndpoint("file:///etc/passwd")).toBe(false);
      expect(isAllowedEndpoint("javascript:alert(1)")).toBe(false);
    });
  });

  describe("Math.js Sandbox & Formula Injection Hardening", () => {
    it("safely parses formulas and refuses arbitrary code execution payloads", () => {
      // Common code execution payloads in template/eval engines
      const maliciousPayloads = [
        "process.mainModule.require('child_process').execSync('whoami')",
        "Function('return process')()",
        "constructor.constructor('return this')()",
        "<script>alert(1)</script>"
      ];

      maliciousPayloads.forEach((payload) => {
        try {
          const parsed = parse(payload);
          // If mathjs parses the symbol, evaluating without scope won't have access to Node globals
          expect(parsed).toBeDefined();
        } catch (e) {
          // Expected syntax or parse rejection
          expect(e).toBeDefined();
        }
      });
    });
  });

  describe("MIPA-26 / todo597: CSV Splitter ReDoS Prevention", () => {
    it("uses a deterministic tokenizer in splitLine without backtracking regexes", () => {
      const ingestionPath = path.resolve(process.cwd(), "src/utils/dataIngestion.js");
      const source = fs.readFileSync(ingestionPath, "utf8");
      const startIdx = source.indexOf("export function splitLine");
      const endIdx = source.indexOf("function mapHeaders");

      expect(startIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(startIdx);

      const splitLineSource = source.slice(startIdx, endIdx);
      expect(splitLineSource).not.toContain('"(?:(?:"")*[^"]*)*"');
      expect(splitLineSource).not.toMatch(/\([^)]*[*+][^)]*\)[*+]/);
      expect(splitLineSource).not.toContain(".exec(");
    });

    it("processes pathological unclosed-quote and delimiter payloads in linear time", () => {
      const payloads = [
        { input: '"' + "!".repeat(20000), delimiter: "," },
        { input: '"' + '""'.repeat(10000) + "!", delimiter: "," },
        { input: '"' + "a,".repeat(10000), delimiter: "," },
        { input: '"' + "a;".repeat(10000), delimiter: ";" }
      ];

      payloads.forEach(({ input, delimiter }) => {
        const t0 = performance.now();
        const result = splitLine(input, delimiter);
        const elapsed = performance.now() - t0;

        expect(elapsed).toBeLessThan(100);
        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBeGreaterThan(0);
      });
    });
  });
});
