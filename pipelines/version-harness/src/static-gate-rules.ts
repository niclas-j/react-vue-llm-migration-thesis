import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import { GATES } from "../../extractor/src/gates.js";
import { stableJson } from "../../experiment-core/src/matrix.js";

export const STATIC_GATES_VERSION = "version-static-gates-v1";

export type StaticGateDirection = "vue-2-to-3" | "react-17-to-18";

export const STATIC_GATE_DIRECTIONS: readonly StaticGateDirection[] = [
  "vue-2-to-3",
  "react-17-to-18",
];

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
};

export const STATIC_GATE_RULES = deepFreeze({
  /** Reasons that exclude a task. Every other non-pass reason is a recorded flag. */
  rejectReasons: [
    "closure-unpaired",
    "entry-is-test-infra",
    "import-target-removed",
    "sibling-import-missing",
    "test-import-missing",
    "dependency-removed",
    "size-entry-loc",
    "size-bundle-tokens",
  ],
  testInfraBasenamePatterns: [
    "^(jest|vitest|vite|webpack|babel|rollup|karma|postcss|tailwind)\\.(config|setup)\\.[cm]?[jt]s$",
    "^setupTests\\.[cm]?[jt]sx?$",
    "^test-setup\\.[cm]?[jt]sx?$",
    "^(jest|vitest|vite|webpack|babel|rollup|karma|postcss|tailwind|eslint|prettier|playwright|cypress|storybook|tsup|nuxt|quasar|vue)\\.config\\.[cm]?[jt]s$",
  ],
  /** Matched only for files directly at the package root, where tool configs live. */
  testInfraPackageRootBasenamePatterns: ["\\.config\\.[cm]?[jt]s$"],
  testInfraPathPatterns: [
    "(^|/)__mocks__/",
    "(^|/)(jest|test|tests|__tests__|\\.storybook)/setup[^/]*$",
  ],
  jestSetupKeys: ["setupFiles", "setupFilesAfterEach", "setupFilesAfterEnv"],
  lintInTransformPlugins: ["vite-plugin-eslint", "@nabla/vite-plugin-eslint"],
  /** vite-plugin-checker only counts when its config enables eslint. */
  lintCheckerPlugin: "vite-plugin-checker",
  ignoredSpecifierPrefixes: ["virtual:", "~icons/", "node:", "data:", "http:", "https:"],
  assetExtensions: [
    ".css",
    ".scss",
    ".sass",
    ".less",
    ".styl",
    ".svg",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".bmp",
    ".woff",
    ".woff2",
    ".ttf",
    ".eot",
    ".otf",
    ".mp3",
    ".mp4",
    ".wav",
    ".json",
    ".md",
    ".html",
    ".txt",
  ],
  reexportDepth: 5,
  upgradeCoupled: {
    "vue-2-to-3": [
      "vue",
      "vue-router",
      "vuex",
      "@vue/test-utils",
      "vue-i18n",
      "vue-class-component",
      "vue-property-decorator",
      "vue-demi",
      "@vue/compiler-sfc",
      "vue-loader",
      "@vitejs/plugin-vue",
      "vue-jest",
      "@vue/vue3-jest",
      "@vue/vue2-jest",
      "vue-meta",
      "portal-vue",
      "vuetify",
      "@vueuse/core",
    ],
    "react-17-to-18": [
      "react",
      "react-dom",
      "@types/react",
      "@types/react-dom",
      "@testing-library/react",
      "@testing-library/react-hooks",
      "react-test-renderer",
      "@types/react-test-renderer",
      "react-redux",
      "@testing-library/user-event",
    ],
  },
  upgradeSuccessors: {
    "vue-2-to-3": {
      "@vue/composition-api": "vue",
      "vue-template-compiler": "@vue/compiler-sfc",
      "@vue/vue2-jest": "@vue/vue3-jest",
      "vue-jest": "@vue/vue3-jest",
      "@vitejs/plugin-vue2": "@vitejs/plugin-vue",
      "vue-i18n-composable": "vue-i18n",
    },
    "react-17-to-18": {
      "@testing-library/react-hooks": "@testing-library/react",
      "@wojtekmaj/enzyme-adapter-react-17": "@testing-library/react",
    },
  },
  frameworkVersionSuffixes: ["-react16", "-react17", "-vue2"],
  frameworkVersionPrefixes: ["vue2-"],
  /** Source and target major; a trailing source major in a package name may become the target. */
  frameworkMajors: {
    "vue-2-to-3": { from: 2, to: 3 },
    "react-17-to-18": { from: 17, to: 18 },
  },
  /** A removed package is upgrade-coupled when its peer range on these excludes the target major. */
  frameworkPeerPackages: {
    "vue-2-to-3": ["vue"],
    "react-17-to-18": ["react", "react-dom"],
  },
  frameworkTestTokens: {
    "vue-2-to-3": {
      tokens: [
        "mount",
        "shallowMount",
        "createLocalVue",
        "localVue",
        "propsData",
        "props:",
        "global:",
        "mocks",
        "stubs",
        "plugins",
        "provide",
        "config.global",
        "nextTick",
        "setProps",
        "setData",
        "emitted",
        "destroy",
        "unmount",
        "createApp",
        "defineComponent",
        "h(",
        "Vue.",
        "new Vue(",
        "Vue.extend(",
      ],
      weakTokens: [],
      optionBlockOpeners: ["new Vue(", "mount(", "shallowMount("],
      importSources: ["vue", "@vue/test-utils", "vue-router", "vuex", "@vue/composition-api"],
    },
    "react-17-to-18": {
      tokens: [
        "act(",
        "createRoot",
        "hydrateRoot",
        "ReactDOM",
        "ReactDOM.render(",
        "unmountComponentAtNode",
        "renderHook",
        "rerender",
        "Adapter",
        "enzyme",
      ],
      /** Framework-only only when the line is otherwise unchanged apart from the token. */
      weakTokens: ["render", "waitFor", "screen."],
      optionBlockOpeners: [],
      importSources: [
        "react",
        "react-dom",
        "react-dom/client",
        "react-dom/test-utils",
        "@testing-library/react",
        "@testing-library/react-hooks",
        "react-test-renderer",
      ],
    },
  },
  testIdFunctions: [
    "getByTestId",
    "queryByTestId",
    "findByTestId",
    "getAllByTestId",
    "queryAllByTestId",
    "findAllByTestId",
  ],
  testIdAttributes: ["data-testid", "data-test", "data-cy"],
  redKind: {
    typecheckPatterns: ["error TS\\d{4,5}", "\\bTS\\d{4,5}:"],
    runtimeMarkers: [
      "TypeError",
      "ReferenceError",
      "SyntaxError",
      "Cannot find module '[^']*' from '[^']*'",
      "Failed to resolve import",
    ],
  },
  /** Changed test lines made of brackets and separators only are neutral. */
  g6NeutralLinePattern: "^[\\s()\\[\\]{},;]+$",
  /** Option lines (`router,`, `el: '#app'`) inside an option block opened by `optionBlockOpeners`. */
  g6OptionLinePattern: "^(?:[A-Za-z_$][\\w$]*\\s*,?|[A-Za-z_$][\\w$]*\\s*:.*)$",
  g6SampleLines: 10,
  /**
   * G7 applies the cross-strand size limits (entry LOC, bundle plus tests in tokens). As in the
   * cross extractor, an S1 entry counts the LOC of its exported declaration, not the whole file.
   */
  sizeGate: {
    minEntryLoc: GATES.minLocEntry,
    maxBundleTokens: GATES.maxTokens,
    s1EntryLoc: "symbol-text",
  },
});

export type StaticGateRules = typeof STATIC_GATE_RULES;

export interface PeerSnapshotEntry {
  version: string | null;
  peerDependencies: Record<string, string>;
}

export interface PeerSnapshot {
  schemaVersion: "version-static-gate-peer-snapshot-v1";
  /** Keyed `<name>@<before version or before range>`. */
  packages: Record<string, PeerSnapshotEntry>;
}

export const PEER_SNAPSHOT_PATH = fileURLToPath(
  new URL("./static-gate-peer-snapshot.json", import.meta.url),
);

function loadPeerSnapshot(): { snapshot: PeerSnapshot; sha256: string } {
  let bytes = "";
  try {
    bytes = fs.readFileSync(PEER_SNAPSHOT_PATH, "utf8");
  } catch {
    return {
      snapshot: { schemaVersion: "version-static-gate-peer-snapshot-v1", packages: {} },
      sha256: sha256Bytes(""),
    };
  }
  return { snapshot: deepFreeze(JSON.parse(bytes)), sha256: sha256Bytes(bytes) };
}

const peerSnapshot = loadPeerSnapshot();

/** Committed npm peerDependencies snapshot; the gates never query the registry themselves. */
export const STATIC_GATE_PEER_SNAPSHOT: PeerSnapshot = peerSnapshot.snapshot;
export const STATIC_GATE_PEER_SNAPSHOT_SHA256 = peerSnapshot.sha256;

/** The peer snapshot feeds G5, so its bytes are part of the rules identity. */
export function staticGateRulesSha256(
  rules: unknown = STATIC_GATE_RULES,
  peerSnapshotSha256: string = STATIC_GATE_PEER_SNAPSHOT_SHA256,
): string {
  return sha256Bytes(stableJson({ version: STATIC_GATES_VERSION, rules, peerSnapshotSha256 }));
}
