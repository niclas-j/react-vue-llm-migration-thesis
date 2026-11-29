const DIRECTION_DEFINITIONS = [
  {
    slug: "react-to-vue",
    canonical: "react->vue",
    label: "React→Vue",
    source: { name: "react", version: null },
    target: { name: "vue", version: null },
    strand: "framework",
    aliases: ["react2vue"],
  },
  {
    slug: "vue-to-react",
    canonical: "vue->react",
    label: "Vue→React",
    source: { name: "vue", version: null },
    target: { name: "react", version: null },
    strand: "framework",
    aliases: ["vue2react"],
  },
  {
    slug: "react-17-to-18",
    canonical: "react@17->react@18",
    label: "React 17→18",
    source: { name: "react", version: "17" },
    target: { name: "react", version: "18" },
    strand: "version",
    aliases: ["react17to18"],
  },
  {
    slug: "vue-2-to-3",
    canonical: "vue@2->vue@3",
    label: "Vue 2→3",
    source: { name: "vue", version: "2" },
    target: { name: "vue", version: "3" },
    strand: "version",
    aliases: ["vue2to3"],
  },
] as const;

/** framework ist ein Altname bestehender Artefakte und bleibt abgeleitet. */
export const MIGRATION_DIRECTIONS = DIRECTION_DEFINITIONS.map((definition) => ({
  ...definition,
  framework: definition.source.name,
  aliases: [...definition.aliases, definition.slug, definition.canonical],
}));

export type MigrationDirection = (typeof MIGRATION_DIRECTIONS)[number];
export type MigrationDirectionSlug = MigrationDirection["slug"];
export type MigrationDirectionId = MigrationDirection["canonical"];

const BY_ALIAS = new Map<string, MigrationDirection>(
  MIGRATION_DIRECTIONS.flatMap((direction) =>
    direction.aliases.map((alias) => [alias.toLowerCase(), direction] as const),
  ),
);

export function resolveMigrationDirection(raw: string): MigrationDirection {
  const direction = BY_ALIAS.get(raw.trim().toLowerCase());
  if (!direction) {
    throw new Error(
      `Unbekannte Richtung ${JSON.stringify(raw)}. Erlaubt: ${MIGRATION_DIRECTIONS.map((entry) => entry.canonical).join(", ")}`,
    );
  }
  return direction;
}

export function resolveMigrationDirections(raw: string): MigrationDirection[] {
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length === 0) throw new Error("Mindestens eine Richtung ist erforderlich");
  const seen = new Set<MigrationDirectionSlug>();
  return values.map(resolveMigrationDirection).filter((direction) => {
    if (seen.has(direction.slug)) return false;
    seen.add(direction.slug);
    return true;
  });
}
