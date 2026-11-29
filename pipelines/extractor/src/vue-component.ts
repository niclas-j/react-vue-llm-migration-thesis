import { ts } from "ts-morph";

/** Module, aus denen `h` bzw. Komponentenfabriken als Vue-Laufzeit gelten. */
export const VUE_RUNTIME_MODULE =
  /^(?:vue|vue-demi|@vue\/(?:runtime-core|runtime-dom|composition-api))(?:\/|$)/;

/** Bewusst enge Liste: nur Fabriken, die nachweislich eine Komponente liefern. */
const COMPONENT_FACTORIES = new Set(["defineAsyncComponent", "defineContainer"]);

export interface VueComponentNameOptions {
  /** Stammt ein Import aus einem Vue-Modul? Default: nur Vue-Laufzeitpakete. */
  isVueModule?: (specifier: string) => boolean;
  fileName?: string;
}

function legacyComponentName(text: string, fallbackName: string): string | null {
  const named = text.match(
    /export\s+(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:defineComponent|Vue\.extend)\s*\(/,
  );
  if (named) return named[1];

  const localDefault =
    text.match(
      /(?:^|\n)\s*const\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:defineComponent|Vue\.extend)\s*</,
    ) ??
    text.match(
      /(?:^|\n)\s*const\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:defineComponent|Vue\.extend)\s*\(/,
    );
  if (localDefault && new RegExp(`export\\s+default\\s+${localDefault[1]}\\b`).test(text)) {
    return localDefault[1];
  }

  if (
    /export\s+default\s+(?:defineComponent|Vue\.extend)\s*\(/.test(text) ||
    (/export\s+default/.test(text) && (/\brender\s*[:(]/.test(text) || /\btemplate\s*:/.test(text)))
  ) {
    return fallbackName;
  }
  return null;
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function isFunctionExpressionLike(node: ts.Node | undefined): node is ts.FunctionLikeDeclaration {
  return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

function callsIdentifier(node: ts.Node, names: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      names.has(child.expression.text)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * Vue-3-Funktionskomponenten (`const X = (props) => h(...)`, optional `X.props = [...]`) und
 * Komponentenfabriken (`defineAsyncComponent`, Stencils `defineContainer`) als exportierte
 * PascalCase-Bindungen. Beides nur, wenn `h` bzw. die Fabrik nachweislich aus einem Vue-Modul
 * stammt — beliebige Fabriken oder Hyperscript-Funktionen anderer Bibliotheken zählen nicht.
 */
function astComponentNames(
  text: string,
  fallbackName: string,
  options: VueComponentNameOptions,
): string[] {
  if (!/\bh\b|defineAsyncComponent|defineContainer/.test(text)) return [];
  const isVueModule =
    options.isVueModule ?? ((specifier: string) => VUE_RUNTIME_MODULE.test(specifier));
  const fileName = options.fileName ?? "component.ts";
  const kind = /\.[cm]?jsx?$/.test(fileName)
    ? fileName.endsWith("x")
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.JS
    : fileName.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);

  const hNames = new Set<string>();
  const factories = new Set<string>();
  let referencesVue = false;
  const destructuredH = new Set<string>();
  const bindings = new Map<string, ts.Node>();
  const exported: string[] = [];
  const propsAssigned = new Set<string>();
  const defaultExpressions: ts.Expression[] = [];

  const visitRequire = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      isVueModule(node.arguments[0].text)
    ) {
      referencesVue = true;
    }
    ts.forEachChild(node, visitRequire);
  };
  visitRequire(source);

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      if (!isVueModule(specifier)) continue;
      referencesVue = true;
      const namedBindings = statement.importClause?.namedBindings;
      if (!namedBindings || !ts.isNamedImports(namedBindings)) continue;
      for (const element of namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === "h") hNames.add(element.name.text);
        if (COMPONENT_FACTORIES.has(imported)) factories.add(element.name.text);
      }
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      const isExported = hasExportModifier(statement);
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isObjectBindingPattern(declaration.name)) {
          for (const element of declaration.name.elements) {
            const imported = element.propertyName?.getText(source) ?? element.name.getText(source);
            if (imported === "h" && ts.isIdentifier(element.name))
              destructuredH.add(element.name.text);
          }
          continue;
        }
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        bindings.set(declaration.name.text, unwrap(declaration.initializer));
        if (isExported) exported.push(declaration.name.text);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      bindings.set(statement.name.text, statement);
      if (hasExportModifier(statement)) exported.push(statement.name.text);
      continue;
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = unwrap(statement.expression);
      if (ts.isIdentifier(expression)) exported.push(expression.text);
      else defaultExpressions.push(expression);
      continue;
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        exported.push((element.propertyName ?? element.name).text);
      }
      continue;
    }
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(statement.expression.left) &&
      ts.isIdentifier(statement.expression.left.expression) &&
      ["props", "emits"].includes(statement.expression.left.name.text)
    ) {
      propsAssigned.add(statement.expression.left.expression.text);
    }
  }
  if (referencesVue) for (const name of destructuredH) hNames.add(name);

  const isFactoryCall = (node: ts.Node): boolean =>
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    factories.has(node.expression.text);
  const isFunctionalComponent = (name: string | null, node: ts.Node): boolean => {
    if (hNames.size === 0) return false;
    if (!ts.isFunctionDeclaration(node) && !isFunctionExpressionLike(node)) return false;
    if (name && propsAssigned.has(name)) return true;
    return !!node.body && callsIdentifier(node.body, hNames);
  };

  const names: string[] = [];
  const add = (name: string) => {
    if (!names.includes(name)) names.push(name);
  };
  for (const local of exported) {
    if (!/^[A-Z]/.test(local)) continue;
    const node = bindings.get(local);
    if (node && (isFactoryCall(node) || isFunctionalComponent(local, node))) add(local);
  }
  for (const expression of defaultExpressions) {
    if (isFactoryCall(expression) || isFunctionalComponent(null, expression)) add(fallbackName);
  }
  return names;
}

/**
 * Erkennt die exportierten Namen von Vue-Komponenten in einer normalen TS-/JS-Datei.
 * Neben SFCs sind insbesondere Bibliothekskomponenten mit `defineComponent` oder
 * `Vue.extend` gültige S2-Einheiten; greift keine dieser Formen, zählen Vue-3-
 * Funktionskomponenten und Komponentenfabriken (siehe `astComponentNames`).
 */
export function exportedVueComponentNames(
  text: string,
  fallbackName: string,
  options: VueComponentNameOptions = {},
): string[] {
  const legacy = legacyComponentName(text, fallbackName);
  if (legacy) return [legacy];
  return astComponentNames(text, fallbackName, options);
}

export function exportedVueComponentName(
  text: string,
  fallbackName: string,
  options: VueComponentNameOptions = {},
): string | null {
  return exportedVueComponentNames(text, fallbackName, options)[0] ?? null;
}
