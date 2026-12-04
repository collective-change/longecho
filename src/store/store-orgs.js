import { defineStore } from "pinia";
import { uid, Notify } from "quasar";
import { unref } from "vue";
import { firebaseAuth, firebaseFunctions } from "@/boot/firebase";
import { httpsCallable } from "firebase/functions";
import {
  orgsRepository,
  bindRepositoryStream,
  unbindRepositoryStream
} from "@/repositories";
import { logger } from "@/utils/logger";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { slugify } from "@/utils/util-slugify";
import { CURRENT_SCHEMA_VERSION } from "@/utils/schemaVersion";
import { resolveOrgRole } from "@/utils/rbac";
import { buildAutoReloadOrgUpdate } from "@/utils/creditWallet";
import { i18n } from "@/boot/i18n";
import { buildSampleOrg, sampleCurrencyFor } from "@/utils/sample-org";
import { compileDraftNodes, roleNodesOf, isCurrencyRoleNode } from "@/utils/util-model-draft";
import { calculateActionsInWorker } from "@/utils/util-trialCalc";
import { useAdHocDocsStore } from "./store-adHocDocs";
import { useCalcResultsStore } from "./store-calcResults";

const SAMPLE_SIMULATION_PARAMS = {
  finalTimeNumber: 120,
  finalTimeUnit: "months",
  numTimeSteps: 120,
  orgWeightingFactor: 1,
  timeStepGrowthRate: 0,
  timeStepNumber: 1,
  timeStepUnit: "months",
  worldToOrgWeightingRatio: 0.5,
  worldWeightingFactor: 1
};

export const useOrgsStore = defineStore("orgs", {
  state: () => ({
    currentOrg: null,
    orgs: null
  }),

  actions: {
    clearOrgs() {
      this.orgs = null;
    },

    updateOrg(payload) {
      logger.debug("Updating organization", { action: "orgs.updateOrg", orgId: payload?.id });
      if (payload.updates.name) {
        payload.updates.nameSlug = slugify(payload.updates.name);
      }
      const newCurrency = payload.updates.currency;
      const pinia = this.$pinia;
      return orgsRepository
        .updateOrg(payload.id, payload.updates)
        .then(async function () {
          Notify.create(i18n.global.t("toastOrgUpdated"));
          if (newCurrency) {
            const modelMod = await import("./store-model");
            if (modelMod.useModelStore) {
              const modelStore = modelMod.useModelStore(pinia);
              if (modelStore.currentModel?.id) {
                const modelId = modelStore.currentModel.id;
                const roleNodes = modelStore.currentModel.roleNodes || {};
                const nodes = modelStore.nodes || [];
                const changedNodes = [];
                nodes.forEach((node) => {
                  if (isCurrencyRoleNode(node, roleNodes) && node.unit !== newCurrency) {
                    changedNodes.push({ id: node.id, changes: { unit: newCurrency } });
                  }
                });
                if (changedNodes.length > 0) {
                  await modelStore.updateNodes({
                    modelId,
                    changedNodes,
                    orgCurrency: newCurrency
                  });
                }
              }
            }
          }
        })
        .catch(function (error) {
          showErrorMessage("Error updating organization", error.message);
        });
    },

    async updateAutoReloadSettings({ orgId, enabled, packageUsd, thresholdCredits }) {
      if (!orgId) {
        throw new Error("orgId is required");
      }
      const updates = buildAutoReloadOrgUpdate({ enabled, packageUsd, thresholdCredits });
      logger.info("Updating organization auto-reload preference", {
        action: "orgs.updateAutoReloadSettings",
        orgId,
        enabled: updates.creditAutoReload.enabled,
        packageUsd: updates.creditAutoReload.packageUsd,
        thresholdCredits: updates.creditAutoReload.thresholdCredits
      });
      await orgsRepository.updateOrg(orgId, updates);
      if (this.currentOrg && this.currentOrg.id === orgId) {
        this.currentOrg = {
          ...this.currentOrg,
          creditAutoReload: updates.creditAutoReload
        };
      }
      if (Array.isArray(this.orgs)) {
        this.orgs = this.orgs.map((org) =>
          org && org.id === orgId
            ? { ...org, creditAutoReload: updates.creditAutoReload }
            : org
        );
      }
      return updates.creditAutoReload;
    },

    async deleteOrg(orgId) {
      try {
        const deleteOrgFn = httpsCallable(firebaseFunctions, "deleteOrganization");
        await deleteOrgFn({ orgId });
        orgsRepository.invalidate(orgId);
        orgsRepository.invalidateQueries();
        Notify.create(i18n.global.t("toastOrgDeleted"));
      } catch (error) {
        logger.warn("deleteOrganization callable failed, falling back to direct delete", {
          action: "orgs.deleteOrg",
          orgId,
          error
        });
        try {
          await orgsRepository.delete(orgId);
          Notify.create(i18n.global.t("toastOrgDeleted"));
        } catch (directError) {
          showErrorMessage("Error deleting organization", directError.message || error.message);
          throw directError;
        }
      }

      const modelMod = await import("./store-model");
      if (modelMod.useModelStore) {
        modelMod.useModelStore(this.$pinia).deleteModel(orgId);
      }
    },

    addOrg(org) {
      const uid = firebaseAuth.currentUser.uid;
      org.users = [uid];
      org.superAdmins = [uid];
      org.roles = { [uid]: "admin" };
      org.schemaVersion = CURRENT_SCHEMA_VERSION.orgs;
      org.createdBy = uid;
      org.nameSlug = slugify(org.name);
      const pinia = this.$pinia;
      return orgsRepository
        .create(org)
        .then(async function (createdOrg) {
          const user = firebaseAuth.currentUser;
          orgsRepository.saveMember(createdOrg.id, user.uid, {
            email: user.email,
            displayName: user.displayName || user.email.split("@")[0],
            role: "admin"
          });
          const modelMod = await import("./store-model");
          if (modelMod.useModelStore) {
            await modelMod.useModelStore(pinia).addOrgMainModel({
              orgId: createdOrg.id,
              modelId: createdOrg.id,
              currency: org.currency
            });
          }
          Notify.create(i18n.global.t("toastOrgAdded"));
          return { orgId: createdOrg.id, nameSlug: org.nameSlug };
        })
        .catch(function (error) {
          showErrorMessage("Error adding organization", error.message);
        });
    },

    // Returns the person's own organization for a solo purchase, creating it
    // if they do not have one yet. Reuses an earlier one so a retried checkout
    // never leaves a second empty organization behind.
    async createPersonalOrg() {
      const user = firebaseAuth.currentUser;
      const existing = await orgsRepository.listByUser(user.uid, { maxResults: 200 });
      const mine = existing.find(
        (d) =>
          d.isPersonal === true &&
          (Array.isArray(d.users)
            ? resolveOrgRole(d, user.uid) === "admin"
            : (d.superAdmins || []).includes(user.uid))
      );
      if (mine) return { orgId: mine.id, nameSlug: mine.nameSlug };

      const name = user.displayName || (user.email || "").split("@")[0] || "Personal";
      const org = {
        name,
        currency: sampleCurrencyFor(unref(i18n.global.locale)),
        isPersonal: true
      };
      const made = await this.addOrg(org);
      if (!made) throw new Error("Could not create your personal workspace.");
      return made;
    },

    // Creates the person's own copy of the sample organization, with its model
    // and actions. Returns the new org's id and name slug.
    async createSampleOrg() {
      const user = firebaseAuth.currentUser;
      const t = (key) => i18n.global.t(key);
      // In the app bundle the global locale is a ref, not a plain string.
      const locale = unref(i18n.global.locale);
      const sample = buildSampleOrg(t, sampleCurrencyFor(locale));

      const org = {
        ...sample.org,
        users: [user.uid],
        superAdmins: [user.uid],
        roles: { [user.uid]: "admin" },
        createdBy: user.uid,
        schemaVersion: CURRENT_SCHEMA_VERSION.orgs,
        nameSlug: slugify(sample.org.name)
      };
      const createdOrg = await orgsRepository.create(org);
      const orgId = createdOrg.id;
      await orgsRepository.saveMember(orgId, user.uid, {
        email: user.email,
        displayName: user.displayName || user.email.split("@")[0],
        role: "admin"
      });
      const modelMod = await import("./store-model");
      if (modelMod.useModelStore) {
        await modelMod.useModelStore(this.$pinia).addOrgMainModel({
          orgId,
          modelId: orgId,
          currency: sample.org.currency,
          withoutStarterNodes: true
        });
      }

      const nodes = compileDraftNodes(sample, () => orgsRepository.allocateNodeId(orgId));
      const idOf = Object.fromEntries(nodes.map((n) => [n.symbol, n.id]));
      const roleNodes = roleNodesOf(nodes);

      const preparedActions = sample.actions.map((action) => ({
        id: orgsRepository.allocateActionId(),
        data: {
          orgId,
          title: action.title,
          notes: action.notes,
          isProject: false,
          actionMchState: { value: "initiating" },
          useSimpleEstimateMethod: false,
          impacts: action.impacts.map(({ symbol, ...impact }) => ({
            ...impact,
            id: uid(),
            nodeId: idOf[symbol]
          })),
          estEffortHrs: action.estEffortHrs,
          effortCompletionPercentage: 0,
          effortCostPerHrType: action.effortCostSymbol ? "use_factor" : "use_average",
          effortCostNodeId: action.effortCostSymbol ? idOf[action.effortCostSymbol] : null,
          customEffortCostPerHr: null,
          estSpending: action.estSpending,
          spentAmount: 0,
          outstandingSpending: action.estSpending,
          totalDirectCost: 0,
          marginalTotalBenefitNpv: 0,
          marginalNetTotalBenefitNpv: 0,
          marginalTotalCostNpv: 0,
          actionLeverage: null,
          initiator: user.uid,
          responsiblePerson: user.uid,
          accountablePerson: user.uid
        }
      }));

      const adHocDocsStore = useAdHocDocsStore(this.$pinia);
      const exchangeRates = adHocDocsStore.exchangeRates || {
        base: sample.org.currency,
        rates: { USD: 1, TWD: 30, [sample.org.currency]: 1 }
      };
      const calc = await calculateActionsInWorker({
        nodes,
        actions: preparedActions.map((a) => ({ id: a.id, ...a.data })),
        simulationParams: SAMPLE_SIMULATION_PARAMS,
        roleNodes,
        exchangeRates,
        orgId,
        modelId: orgId,
        orgCurrency: sample.org.currency,
        currentUserId: user.uid
      });
      if (!calc.ok) {
        throw new Error(calc.errorMessage || "Failed to calculate sample actions");
      }

      const resultsById = Object.fromEntries((calc.actionsResults || []).map((r) => [r.id, r]));
      const actionsToWrite = preparedActions.map(({ id, data }) => {
        const matchedResult = resultsById[id];
        const calculatedFields = matchedResult
          ? {
              ...matchedResult.effectiveResultsNumbers,
              effectiveResultsNumbers: matchedResult.effectiveResultsNumbers,
              branchAndBlockeesResultsNumbers: matchedResult.branchAndBlockeesResultsNumbers,
              effectiveChainedCostsAndImpacts: matchedResult.effectiveChainedCostsAndImpacts,
              effectiveChainedCostsAndImpactsExcludingSelf:
                matchedResult.effectiveChainedCostsAndImpactsExcludingSelf,
              ...(matchedResult.inheritedResultsNumbers
                ? { inheritedResultsNumbers: matchedResult.inheritedResultsNumbers }
                : {})
            }
          : {};
        return {
          id,
          data: {
            ...data,
            ...calculatedFields
          }
        };
      });

      await orgsRepository.commitSampleWorkspace({
        orgId,
        userId: user.uid,
        nodes,
        roleNodes,
        actions: actionsToWrite,
        actionsSchemaVersion: CURRENT_SCHEMA_VERSION.actions
      });
      if (calc.baseline) {
        const calcResultsStore = useCalcResultsStore(this.$pinia);
        await Promise.resolve(calcResultsStore.saveBaseline(calc.baseline)).catch(() => {});
      }
      Notify.create(t("toastSampleCreated"));
      return { orgId, nameSlug: org.nameSlug };
    },

    bindOrgs() {
      const userId = firebaseAuth.currentUser.uid;
      return bindRepositoryStream(this, "orgs", (onData, onError) =>
        orgsRepository.subscribeByUser(userId, onData, { onError })
      );
    },

    unbindOrgs() {
      unbindRepositoryStream(this, "orgs", false); // don't reset data when unbinding
    },

    bindCurrentOrg(orgId) {
      return bindRepositoryStream(this, "currentOrg", (onData, onError) =>
        orgsRepository.subscribe(orgId, onData, { onError })
      );
    },

    unbindCurrentOrg() {
      unbindRepositoryStream(this, "currentOrg", true);
    }
  }
});

export default useOrgsStore;
