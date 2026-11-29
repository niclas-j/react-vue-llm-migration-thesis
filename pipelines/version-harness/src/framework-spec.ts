import type { Framework, SearchLanguage } from "./types.js";

export interface FrameworkMigrationSpec {
  framework: Framework;
  dependency: Framework;
  fromMajor: number;
  toMajor: number;
  topic: Framework;
  searchLanguages: SearchLanguage[];
  commitQueries: string[];
  prQueries: string[];
  /** Zusätzliche Titelphrasen für `--query-set=extended`; eingefrorene Snapshots bleiben `base`. */
  prQueriesExtension: string[];
  /**
   * Phrasen, die nur ohne Bot-Pull-Requests gesucht werden. Bot-PRs (Dependabot, Renovate) sind
   * reine Versionsanhebungen ohne Migrationsarbeit am Code und machen bei den beiden generischen
   * Phrasen über 80 % der Titeltreffer aus. Der Ausschluss gilt ausschließlich für diese Phrasen;
   * die Basisqueries bleiben unverändert. [DECISION/setup]
   */
  prQueriesBotExcluded: string[];
  slug: string;
}

const SPECS: Record<Framework, FrameworkMigrationSpec> = {
  vue: {
    framework: "vue",
    dependency: "vue",
    fromMajor: 2,
    toMajor: 3,
    topic: "vue",
    searchLanguages: ["TypeScript", "JavaScript", "Vue"],
    commitQueries: ['"migrate to vue 3"', '"migration to vue 3"', '"upgrade to vue 3"'],
    prQueries: [
      "vue3",
      "vue2",
      "vue migration",
      "vue migrate",
      "vue upgrade",
      "vue support",
      '"migrate to vue 3"',
      '"migration to vue 3"',
      '"upgrade to vue 3"',
      '"vue 2 to vue 3"',
      '"vue2 to vue3"',
      '"vue3 migration"',
      '"support vue 3"',
      '"vue 3 support"',
      '"vue3 support"',
      '"vue 3 compatibility"',
      '"vue3 compatibility"',
      '"port to vue 3"',
      '"move to vue 3"',
      '"switch to vue 3"',
      '"convert to vue 3"',
    ],
    // Ohne Satzzeichen-Dubletten: GitHub sucht im Titel tokenisiert, "vue@3"/"vue-next"/
    // "@vue/compat" liefern exakt dieselben Treffer wie "vue 3"/"vue next"/"vue compat".
    prQueriesExtension: [
      '"vue 3"',
      '"vue 3.0"',
      '"vue next"',
      '"nuxt 3"',
      "nuxt3",
      '"nuxt bridge"',
      '"vue compat"',
      '"migration build"',
      '"vue-demi"',
      '"composition api"',
      '"vuetify 3"',
      '"element-plus"',
      '"vue-router 4"',
      '"vuex 4"',
      '"vue-test-utils 2"',
    ],
    prQueriesBotExcluded: ['"vue 3"'],
    slug: "vue-2-to-3",
  },
  react: {
    framework: "react",
    dependency: "react",
    fromMajor: 17,
    toMajor: 18,
    topic: "react",
    searchLanguages: ["TypeScript", "JavaScript"],
    commitQueries: [
      '"migrate to react 18"',
      '"migration to react 18"',
      '"upgrade to react 18"',
      '"update react from 17 to 18"',
    ],
    prQueries: [
      "react18",
      "react17",
      "react migration",
      '"upgrade to react 18"',
      '"migrate to react 18"',
      '"migration to react 18"',
      '"react 17 to react 18"',
      '"react17 to react18"',
      '"react 18 migration"',
      '"support react 18"',
      '"react 18 support"',
      '"react18 support"',
      '"react 18 compatibility"',
      '"react18 compatibility"',
      '"update react from 17 to 18"',
    ],
    prQueriesExtension: [
      '"react 18"',
      "createRoot",
      '"concurrent mode"',
      '"react-dom 18"',
      '"testing-library/react 13"',
    ],
    prQueriesBotExcluded: ['"react 18"'],
    slug: "react-17-to-18",
  },
};

export function frameworkSpec(raw?: string): FrameworkMigrationSpec {
  const framework = (raw ?? "vue").trim().toLowerCase();
  if (framework !== "vue" && framework !== "react") {
    throw new Error(`--framework erwartet vue|react, erhielt ${raw}`);
  }
  return SPECS[framework];
}

export function migrationLabel(spec: FrameworkMigrationSpec): string {
  return `${spec.framework} ${spec.fromMajor}→${spec.toMajor}`;
}
