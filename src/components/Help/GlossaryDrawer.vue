<template>
  <q-dialog
    v-model="isOpen"
    position="right"
    full-height
    transition-show="slide-left"
    transition-hide="slide-right"
    class="glossary-drawer-dialog"
  >
    <q-card
      class="glossary-drawer-card column full-height no-wrap bg-white"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('glossaryDrawer.title')"
      data-testid="glossary-drawer-card"
    >
      <!-- Header -->
      <q-card-section class="bg-primary text-white q-py-sm q-px-md">
        <div class="row items-center justify-between no-wrap">
          <div class="row items-center q-gutter-sm col">
            <q-icon name="menu_book" size="sm" />
            <div class="col">
              <div class="text-subtitle1 text-weight-bold ellipsis">
                {{ $t("glossaryDrawer.title") }}
              </div>
              <div class="text-caption text-blue-1">
                {{ $t("glossaryDrawer.subtitle") }}
              </div>
            </div>
          </div>
          <q-btn
            icon="close"
            flat
            round
            dense
            color="white"
            data-testid="glossary-drawer-close"
            :aria-label="$t('Close')"
            @click="closeDrawer"
          />
        </div>
      </q-card-section>

      <!-- Search Bar -->
      <q-card-section class="q-py-sm q-px-md bg-grey-1 glossary-drawer-border-bottom">
        <q-input
          ref="searchInput"
          v-model="searchQuery"
          dense
          outlined
          clearable
          bg-color="white"
          :placeholder="$t('glossaryDrawer.searchPlaceholder')"
          :aria-label="$t('glossaryDrawer.searchPlaceholder')"
          data-testid="glossary-search-input"
        >
          <template v-slot:prepend>
            <q-icon name="search" color="grey-6" />
          </template>
          <template v-slot:append>
            <kbd v-if="!searchQuery" class="shortcut-kbd-inline">/</kbd>
          </template>
        </q-input>
      </q-card-section>

      <!-- Tabs -->
      <q-tabs
        v-model="activeTab"
        dense
        class="text-grey-7 bg-white glossary-drawer-border-bottom"
        active-color="primary"
        indicator-color="primary"
        align="justify"
        no-caps
      >
        <q-tab
          name="glossary"
          icon="auto_stories"
          data-testid="glossary-tab-concepts"
        >
          <span class="q-ml-xs">{{ $t("glossaryDrawer.tabConcepts") }}</span>
          <q-badge color="primary" class="q-ml-xs" rounded>
            {{ filteredTerms.length }}
          </q-badge>
        </q-tab>
        <q-tab
          name="shortcuts"
          icon="keyboard"
          data-testid="glossary-tab-shortcuts"
        >
          <span class="q-ml-xs">{{ $t("glossaryDrawer.tabShortcuts") }}</span>
          <q-badge color="grey-7" class="q-ml-xs" rounded>
            {{ filteredShortcuts.length }}
          </q-badge>
        </q-tab>
      </q-tabs>

      <!-- Category Filter Chips (Concepts Tab Only) -->
      <div
        v-if="activeTab === 'glossary'"
        class="row q-gutter-xs q-px-md q-py-sm bg-grey-1 glossary-drawer-border-bottom"
      >
        <q-btn
          v-for="cat in categories"
          :key="cat"
          dense
          no-caps
          unelevated
          size="sm"
          rounded
          :color="selectedCategory === cat ? 'primary' : 'white'"
          :text-color="selectedCategory === cat ? 'white' : 'grey-8'"
          :class="selectedCategory === cat ? '' : 'glossary-category-inactive'"
          :label="$t(categoryLabelKey(cat))"
          :data-testid="`glossary-category-${cat}`"
          @click="selectedCategory = cat"
        />
      </div>

      <!-- Scrollable Content -->
      <q-card-section class="col scroll q-pa-md">
        <!-- Tab 1: Causal Concepts -->
        <div v-if="activeTab === 'glossary'">
          <div
            v-if="filteredTerms.length === 0"
            class="text-center q-pa-lg text-grey-7"
            data-testid="glossary-empty-state"
          >
            <q-icon name="search_off" size="2.5rem" color="grey-5" />
            <div class="text-body2 q-mt-sm">{{ $t("glossaryDrawer.noResults") }}</div>
            <q-btn
              flat
              dense
              no-caps
              color="primary"
              class="q-mt-sm"
              :label="$t('glossaryDrawer.clearFilters')"
              data-testid="glossary-clear-filters"
              @click="clearFilters"
            />
          </div>

          <div v-else class="column q-gutter-sm">
            <q-card
              v-for="term in filteredTerms"
              :key="term.id"
              flat
              bordered
              class="glossary-term-card rounded-borders"
              data-testid="glossary-term-card"
              :data-term-id="term.id"
            >
              <q-card-section class="q-pa-sm">
                <div class="row items-center justify-between q-mb-xs">
                  <div class="text-subtitle2 text-weight-bold text-grey-9">
                    {{ $t(term.termKey) }}
                  </div>
                  <q-badge outline color="primary" class="text-caption">
                    {{ $t(categoryLabelKey(term.category)) }}
                  </q-badge>
                </div>
                <div class="text-body2 text-grey-8 glossary-term-text">
                  {{ $t(term.textKey) }}
                </div>
                <div
                  v-if="term.formula"
                  class="q-mt-xs q-pa-xs bg-blue-grey-1 rounded-borders"
                  data-testid="glossary-term-formula"
                >
                  <div class="text-caption text-grey-7 text-weight-medium">
                    {{ $t("glossaryDrawer.formulaLabel") }}
                  </div>
                  <code class="glossary-formula-code text-primary">{{ term.formula }}</code>
                  <div v-if="term.formulaNoteKey" class="text-caption text-grey-8 q-mt-xs">
                    {{ $t(term.formulaNoteKey) }}
                  </div>
                </div>
              </q-card-section>
            </q-card>
          </div>
        </div>

        <!-- Tab 2: Keyboard & Canvas Shortcuts -->
        <div v-else>
          <div
            v-if="filteredShortcuts.length === 0"
            class="text-center q-pa-lg text-grey-7"
            data-testid="glossary-empty-state"
          >
            <q-icon name="keyboard" size="2.5rem" color="grey-5" />
            <div class="text-body2 q-mt-sm">{{ $t("glossaryDrawer.noResults") }}</div>
            <q-btn
              flat
              dense
              no-caps
              color="primary"
              class="q-mt-sm"
              :label="$t('glossaryDrawer.clearFilters')"
              data-testid="glossary-clear-filters"
              @click="clearFilters"
            />
          </div>

          <q-list v-else bordered separator class="rounded-borders">
            <q-item
              v-for="item in filteredShortcuts"
              :key="item.id"
              class="q-py-sm"
              data-testid="glossary-shortcut-item"
              :data-shortcut-id="item.id"
            >
              <q-item-section>
                <q-item-label class="text-weight-medium text-grey-9">
                  {{ $t(item.labelKey) }}
                </q-item-label>
                <q-item-label caption class="text-grey-8 q-mt-xs">
                  {{ $t(item.descriptionKey) }}
                </q-item-label>
                <q-item-label caption class="text-primary q-mt-xs">
                  {{ $t(item.contextKey) }}
                </q-item-label>
              </q-item-section>
              <q-item-section side top>
                <div class="row items-center no-wrap q-gutter-xs">
                  <template v-for="(keyLabel, idx) in item.keys" :key="keyLabel">
                    <span v-if="idx > 0" class="text-caption text-grey-6">+</span>
                    <kbd class="shortcut-kbd">{{ keyLabel }}</kbd>
                  </template>
                </div>
              </q-item-section>
            </q-item>
          </q-list>
        </div>
      </q-card-section>

      <!-- Footer -->
      <q-card-section class="q-py-sm q-px-md bg-grey-1 glossary-drawer-border-top">
        <div class="row items-center justify-between q-gutter-xs">
          <div class="text-caption text-grey-7">
            {{ $t("glossaryDrawer.footerHint") }}
          </div>
          <q-btn
            flat
            dense
            no-caps
            color="primary"
            icon="open_in_new"
            size="sm"
            to="/settings/help"
            :label="$t('glossaryDrawer.fullHelpLink')"
            data-testid="glossary-full-help-btn"
            @click="closeDrawer"
          />
        </div>
      </q-card-section>
    </q-card>
  </q-dialog>
</template>

<script>
import {
  GLOSSARY_CATEGORIES,
  GLOSSARY_TERMS,
  SHORTCUT_ITEMS,
  filterGlossaryTerms,
  filterShortcuts,
  isDrawerSearchFocusEvent
} from "@/utils/glossaryShortcuts";

const CATEGORY_LABEL_KEYS = {
  all: "glossaryDrawer.categoryAll",
  modeling: "glossaryDrawer.categoryModeling",
  dynamics: "glossaryDrawer.categoryDynamics",
  actions: "glossaryDrawer.categoryActions"
};

export default {
  name: "GlossaryDrawer",
  props: {
    modelValue: {
      type: Boolean,
      default: false
    }
  },
  emits: ["update:modelValue"],
  data() {
    return {
      activeTab: "glossary",
      searchQuery: "",
      selectedCategory: "all",
      categories: GLOSSARY_CATEGORIES
    };
  },
  computed: {
    isOpen: {
      get() {
        return this.modelValue;
      },
      set(val) {
        this.$emit("update:modelValue", val);
      }
    },
    filteredTerms() {
      return filterGlossaryTerms(
        GLOSSARY_TERMS,
        this.searchQuery,
        this.selectedCategory,
        (key) => this.$t(key)
      );
    },
    filteredShortcuts() {
      return filterShortcuts(
        SHORTCUT_ITEMS,
        this.searchQuery,
        (key) => this.$t(key)
      );
    }
  },
  watch: {
    modelValue(val) {
      if (!val) {
        this.clearFilters();
      }
    }
  },
  mounted() {
    window.addEventListener("keydown", this.onDrawerKeydown);
  },
  beforeUnmount() {
    window.removeEventListener("keydown", this.onDrawerKeydown);
  },
  methods: {
    categoryLabelKey(category) {
      return CATEGORY_LABEL_KEYS[category] || "glossaryDrawer.categoryAll";
    },
    closeDrawer() {
      this.$emit("update:modelValue", false);
    },
    clearFilters() {
      this.searchQuery = "";
      this.selectedCategory = "all";
    },
    onDrawerKeydown(event) {
      if (!this.modelValue) return;
      if (isDrawerSearchFocusEvent(event)) {
        event.preventDefault();
        this.$refs.searchInput?.focus?.();
      }
    }
  }
};
</script>

<style scoped>
.glossary-drawer-card {
  width: 440px;
  max-width: 100vw;
}
.glossary-drawer-border-bottom {
  border-bottom: 1px solid var(--le-border-subtle, #e0e0e0);
}
.glossary-drawer-border-top {
  border-top: 1px solid var(--le-border-subtle, #e0e0e0);
}
.glossary-category-inactive {
  border: 1px solid var(--le-border-strong, #d0d7de);
}
.glossary-term-text {
  line-height: 1.45;
}
.glossary-formula-code {
  display: block;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.8rem;
  word-break: break-word;
}
.shortcut-kbd {
  display: inline-block;
  padding: 2px 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--le-text-primary, #24292f);
  background-color: var(--le-surface-muted, #f6f8fa);
  border: 1px solid var(--le-border-strong, #d0d7de);
  border-bottom-width: 2px;
  border-radius: 4px;
  white-space: nowrap;
}
.shortcut-kbd-inline {
  display: inline-block;
  padding: 0 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.75rem;
  color: var(--le-text-secondary, #57606a);
  background-color: var(--le-surface-muted, #f6f8fa);
  border: 1px solid var(--le-border-strong, #d0d7de);
  border-radius: 3px;
}
</style>
