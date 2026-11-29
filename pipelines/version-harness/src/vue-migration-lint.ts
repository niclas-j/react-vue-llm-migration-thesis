export interface VueLintHint {
  path: string;
  line: number;
  snippet: string;
  hint: string;
  rule: string;
}

interface LintRule {
  rule: string;
  pattern: RegExp;
  hint: string;
  /** "style" läuft nur im Style-Block, alle anderen Regeln nur außerhalb davon. */
  scope?: "style";
}

const SOURCE_FILE = /\.(?:vue|tsx?|jsx?)$/i;
const COMMENT_LINE = /^(?:\/\/|\*)/;
const SNIPPET_LIMIT = 80;
const HINT_LIMIT = 30;

const RULES: LintRule[] = [
  {
    rule: "listeners",
    pattern: /\$listeners\b/,
    hint: '`$listeners` entfällt in Vue 3; Listener liegen in `$attrs` (`v-bind="$attrs"`)',
  },
  {
    rule: "scoped-slots",
    pattern: /\$scopedSlots\b/,
    hint: "`$scopedSlots` entfällt; `$slots.<name>` ist in Vue 3 eine Funktion",
  },
  {
    rule: "slot-syntax",
    pattern: /\bslot-scope=|\sslot="[^"]+"/,
    hint: '`slot`/`slot-scope` entfallen; `v-slot:<name>="props"` bzw. `#<name>`',
  },
  {
    rule: "set-delete",
    pattern: /\$(?:set|delete)\(|\bVue\.(?:set|delete)\(/,
    hint: "`$set`/`$delete` entfallen; direkte Zuweisung/`delete` ist reaktiv",
  },
  {
    rule: "event-bus",
    pattern: /\$(?:on|off|once)\(/,
    hint: "`$on`/`$off`/`$once` entfallen (kein Event-Bus auf der Instanz)",
  },
  {
    rule: "children",
    pattern: /\$children\b/,
    hint: "`$children` entfällt; Template-Refs verwenden",
  },
  {
    rule: "functional",
    pattern: /\bfunctional\s*:\s*true/,
    hint: "`functional: true` entfällt; funktionale Komponenten sind einfache Funktionen oder normale Komponenten",
  },
  {
    rule: "sync",
    pattern: /\bv-bind:[\w-]+\.sync\b|:[\w-]+\.sync=/,
    hint: "`.sync` entfällt; `v-model:<prop>` mit Event `update:<prop>`",
  },
  {
    rule: "model-option",
    pattern: /^\s*model\s*:\s*\{/,
    hint: "Option `model: { prop, event }` entfällt; Prop + `emits` mit `update:<prop>` und `v-model:<prop>`",
  },
  {
    rule: "filters",
    pattern: /^\s*filters\s*:\s*\{/,
    hint: "Option `filters` entfällt; Methoden/Computed verwenden",
  },
  {
    rule: "global-api",
    pattern:
      /\bVue\.(?:extend|component|directive|mixin|use|filter|prototype|observable|nextTick|config)\b|\bnew Vue\(/,
    hint: "Globale `Vue.*`-API entfällt; `defineComponent`/`createApp`/`app.use`/`reactive`/`nextTick`-Import",
  },
  {
    rule: "render-h",
    pattern: /\$createElement\b|\brender\s*\(\s*h\b|\brender\s*:\s*function\s*\(\s*h\b/,
    hint: "`render(h)`/`$createElement` entfallen; `h` aus `vue` importieren",
  },
  {
    rule: "lifecycle-rename",
    pattern: /\b(?:beforeDestroy|destroyed)\s*\(/,
    hint: "`beforeDestroy`/`destroyed` heißen `beforeUnmount`/`unmounted`",
  },
  {
    rule: "hook-event",
    pattern: /@hook:/,
    hint: "`@hook:*` entfällt; `@vue:<lifecycle>`",
  },
  {
    rule: "transition-class",
    pattern: /-enter\s*[,{]|-leave\s*[,{]/,
    hint: "Transition-Klassen `v-enter`/`v-leave` heißen `v-enter-from`/`v-leave-from`",
    scope: "style",
  },
  {
    rule: "emit-input",
    pattern: /\$emit\(\s*['"]input['"]/,
    hint: "`$emit('input')` ist in Vue 3 kein v-model-Event; bei Prop `value` → `update:value` (und in `emits` deklarieren)",
  },
  {
    rule: "key-on-child-of-template-vfor",
    pattern: /<template\s+[^>]*v-for=(?![^>]*:key)/,
    hint: "Bei `<template v-for>` gehört `:key` auf das `<template>`",
  },
];

/** Statischer Restmuster-Check: Vue-2-APIs, die es in Vue 3 nicht mehr gibt oder die umbenannt wurden. */
export function lintVueMigration(files: Array<{ path: string; content: string }>): VueLintHint[] {
  const hints: VueLintHint[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!SOURCE_FILE.test(file.path)) continue;
    let inStyle = false;
    const lines = file.content.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      const styleOpens = /<style\b/i.test(line);
      const styleCloses = /<\/style>/i.test(line);
      const styleLine = inStyle || styleOpens;
      if (styleOpens) inStyle = true;
      if (styleCloses) inStyle = false;
      if (COMMENT_LINE.test(trimmed)) continue;
      for (const rule of RULES) {
        if ((rule.scope === "style") !== styleLine) continue;
        if (!rule.pattern.test(line)) continue;
        const key = `${file.path}\u0000${rule.rule}\u0000${index + 1}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hints.push({
          path: file.path,
          line: index + 1,
          snippet: trimmed.slice(0, SNIPPET_LIMIT),
          hint: rule.hint,
          rule: rule.rule,
        });
      }
    }
  }
  return hints.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
}

export function renderLintBlock(hints: VueLintHint[]): string {
  if (!hints.length) return "";
  const shown = hints.slice(0, HINT_LIMIT);
  const lines = [
    "Statische Prüfung der aktuellen Closure — Vue-2-APIs ohne Vue-3-Entsprechung (Datei:Zeile → Hinweis); keine Testaussage, nur Muster:",
    ...shown.map((hint) => `- ${hint.path}:${hint.line} \`${hint.snippet}\` → ${hint.hint}`),
  ];
  if (hints.length > HINT_LIMIT) {
    const counts = new Map<string, number>();
    for (const hint of hints) counts.set(hint.rule, (counts.get(hint.rule) ?? 0) + 1);
    const summary = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([rule, count]) => `${rule}=${count}`)
      .join(", ");
    lines.push(`… und ${hints.length - HINT_LIMIT} weitere Treffer (gleiche Regeln)`);
    lines.push(`Treffer je Regel: ${summary}`);
  }
  // Der Block steht im Template direkt vor Fließtext; der Abstand gehört zum Block, nicht ins Template.
  return `${lines.join("\n")}\n\n`;
}
