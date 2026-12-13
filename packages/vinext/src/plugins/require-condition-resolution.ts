import MagicString from "magic-string";
import { readFile } from "node:fs/promises";
import path from "pathslash";
import { createIdResolver, parseAst, parseSync, type Environment, type Plugin } from "vite";
import {
  collectBindingNames,
  forEachAstChild,
  hasRange,
  isAstRecord,
  isIdentifierNamed,
  nodeArray,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
  type AstRecord,
} from "./ast-utils.js";
import {
  collectDirectScopeBindings,
  collectLoopScopeBindings,
  collectSwitchScopeBindings,
  collectVarScopeBindings,
  createAstScope,
  hasAstBinding,
  isFunctionNode,
  type AstScope,
} from "./ast-scope.js";
import { magicStringTransformResult } from "./transform-result.js";
import { isPathInside, stripViteModuleQuery } from "../utils/path.js";
import { canNodeImport } from "./pages-node-externals.js";

const LITERAL_REQUIRE_RE = /\brequire\s*\(/;
const CONDITIONAL_REQUIRE_SCRIPT_ID_RE = /\.vinext-require\.(?:js|jsx|ts|tsx)$/i;
type LiteralRequire = {
  argument: AstRecord & { start: number; end: number };
  specifier: string;
};

type SyntheticModuleType = "js" | "jsx" | "json" | "ts" | "tsx";

const MODULE_KEYWORD_RE = /\b(?:import|export)\b/;
const SAME_PACKAGE_SPECIFIER_RE = /^[./#]/;

type RequireContext = "module" | "evaluation" | "function";

type ESMRequire = {
  call: AstRecord & { start: number; end: number };
  argument: AstRecord & { start: number; end: number };
  specifier: string;
  context: RequireContext;
};

function parseProgramResult(
  id: string,
  code: string,
  lang: NonNullable<ReturnType<typeof scriptParserLanguage>>,
) {
  try {
    const result = parseSync(id, code, {
      astType: "ts",
      lang,
      sourceType: "module",
    });
    return result.errors.some((error) => error.severity === "Error") ? null : result;
  } catch {
    return null;
  }
}

function isUnbundledServerDependency(environment: Environment, file: string): boolean {
  return (
    environment.mode === "dev" &&
    environment.config.dev.moduleRunnerTransform === true &&
    !isPathInside(environment.config.cacheDir, file) &&
    !environment.config.plugins.some((plugin) => plugin.name.startsWith("vitest:"))
  );
}

function collectESMRequires(root: AstRecord): ESMRequire[] {
  const requires: ESMRequire[] = [];
  const rootScope = createAstScope(null);
  collectDirectScopeBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(node: AstRecord, parentScope: AstScope, context: RequireContext): void {
    let scope = parentScope;

    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      collectBindingNames(node.id, parameterScope.bindings);

      for (const parameter of nodeArray(node.params)) {
        collectBindingNames(parameter, parameterScope.bindings);
        if (isAstRecord(parameter)) visit(parameter, parameterScope, "function");
      }

      const body = isAstRecord(node.body) ? node.body : null;
      if (body) {
        const bodyScope = createAstScope(parameterScope);
        collectDirectScopeBindings(body, bodyScope);
        collectVarScopeBindings(body, bodyScope);

        if (body.type === "BlockStatement") {
          for (const statement of nodeArray(body.body)) {
            if (isAstRecord(statement)) visit(statement, bodyScope, "function");
          }
        } else {
          visit(body, bodyScope, "function");
        }
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      if (isAstRecord(node.discriminant)) {
        visit(node.discriminant, parentScope, context);
      }
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of nodeArray(node.cases)) {
        if (isAstRecord(switchCase)) visit(switchCase, switchScope, context);
      }
      return;
    }

    if (
      (node.type === "BlockStatement" && node !== root) ||
      node.type === "StaticBlock" ||
      node.type === "TSModuleBlock"
    ) {
      scope = createAstScope(parentScope);
      collectDirectScopeBindings(node, scope);
      if (node.type === "StaticBlock" || node.type === "TSModuleBlock") {
        collectVarScopeBindings(node, scope);
      }
    } else if (node.type === "CatchClause") {
      scope = createAstScope(parentScope);
      collectBindingNames(node.param, scope.bindings);
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      scope = createAstScope(parentScope);
      collectLoopScopeBindings(node, scope);
    } else if (node.type === "ClassExpression" && node.id) {
      scope = createAstScope(parentScope);
      collectBindingNames(node.id, scope.bindings);
    }

    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = nodeArray(node.arguments);
      const argument = unwrapExpression(args[0]);
      const specifier = staticStringValue(argument);

      if (
        isIdentifierNamed(callee, "require") &&
        !hasAstBinding(scope, "require") &&
        args.length === 1 &&
        argument &&
        hasRange(argument) &&
        hasRange(node) &&
        specifier !== null
      ) {
        requires.push({
          call: node as AstRecord & { start: number; end: number },
          argument,
          specifier,
          context,
        });
        return;
      }
    }

    // Instance field initializers run when an instance is constructed, not
    // while the module or class is evaluated.
    if (
      (node.type === "PropertyDefinition" || node.type === "AccessorProperty") &&
      node.static !== true &&
      isAstRecord(node.value)
    ) {
      const value = node.value;
      forEachAstChild(node, (child) => visit(child, scope, child === value ? "function" : context));
      return;
    }

    const childContext =
      context === "module" &&
      (node.type === "ClassBody" ||
        node.type === "TSModuleBlock" ||
        node.type === "TSEnumDeclaration")
        ? "evaluation"
        : context;

    forEachAstChild(node, (child) => visit(child, scope, childContext));
  }

  for (const statement of nodeArray(root.body)) {
    if (isAstRecord(statement)) visit(statement, rootScope, "module");
  }
  return requires;
}

function hoistPosition(code: string, program: AstRecord): number {
  const body = nodeArray(program.body);
  const statement = body.find(
    (value) =>
      !isAstRecord(value) ||
      value.type !== "ExpressionStatement" ||
      typeof value.directive !== "string",
  );
  if (!isAstRecord(statement) || typeof statement.start !== "number") {
    return code.length;
  }

  const declaration = isAstRecord(statement.declaration) ? statement.declaration : null;
  const decorators =
    declaration && Array.isArray(declaration.decorators)
      ? declaration.decorators
      : Array.isArray(statement.decorators)
        ? statement.decorators
        : [];

  const starts = [statement.start];
  for (const decorator of decorators) {
    if (isAstRecord(decorator) && typeof decorator.start === "number") {
      starts.push(decorator.start);
    }
  }
  return Math.min(...starts);
}

function lowerESMRequires(code: string, program: AstRecord, requires: ESMRequire[]): MagicString {
  let prefix = "__vinext_require_";
  while (code.includes(prefix)) prefix += "$";

  const interop = `${prefix}_`;
  const load = `${prefix}load__`;
  const output = new MagicString(code);

  const loadsLast = new Set(
    requires.flatMap(({ specifier }) =>
      SAME_PACKAGE_SPECIFIER_RE.test(specifier) ? [specifier] : [],
    ),
  );
  for (const { specifier, context } of requires) {
    if (context === "evaluation") loadsLast.delete(specifier);
  }

  const hoisted = new Map<string, string>();
  let deferred = "";

  for (const { call, argument, specifier, context } of requires) {
    const target = code.slice(argument.start, argument.end);

    if (context === "module") {
      output.update(call.start, argument.start, `${interop}(await import(`);
      output.update(argument.end, call.end, "))");
      continue;
    }

    let name = hoisted.get(specifier);
    if (!name) {
      name = `${prefix}${hoisted.size}__`;
      hoisted.set(specifier, name);
      const declaration = `const ${name} = await ${load}(import(${target}));`;

      if (loadsLast.has(specifier)) {
        deferred += `\n${declaration}`;
      } else {
        output.appendLeft(hoistPosition(code, program), declaration);
      }
    }
    output.update(call.start, call.end, `${name}()`);
  }

  output.append(
    deferred +
      `\nfunction ${interop}(m) { if ("module.exports" in m) return m["module.exports"]; return m.__cjs_module_runner_transform || ("default" in m && Object.keys(m).every((k) => k === "default" || m[k] === m.default?.[k])) ? m.default : m; }` +
      (hoisted.size > 0
        ? `\nfunction ${load}(load) { return load.then((m) => () => ${interop}(m), (error) => () => { throw error; }); }`
        : ""),
  );

  return output;
}

export function isConditionalRequireScriptModuleId(id: string): boolean {
  return CONDITIONAL_REQUIRE_SCRIPT_ID_RE.test(stripViteModuleQuery(id));
}

function syntheticModuleType(id: string): SyntheticModuleType {
  const extension = path.extname(stripViteModuleQuery(id)).toLowerCase();
  if (extension === ".json") return "json";
  if (extension === ".jsx") return "jsx";
  if (extension === ".tsx") return "tsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
  return "js";
}

function literalString(value: unknown): string | null {
  const node = unwrapExpression(value);
  return staticStringValue(node);
}

function isPackageSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("#") ||
    (!specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("\\") &&
      !/^[a-z][a-z\d+.-]*:/i.test(specifier))
  );
}

function collectLiteralRequires(code: string, id: string): LiteralRequire[] {
  let ast: ReturnType<typeof parseAst>;
  try {
    ast = parseAst(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return [];
  }

  const root = isAstRecord(ast) ? ast : null;
  if (!root) return [];
  const requires: LiteralRequire[] = [];
  const rootScope = createAstScope(null);
  collectDirectScopeBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(node: AstRecord, parentScope: AstScope): void {
    let scope = parentScope;
    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      collectBindingNames(node.id, parameterScope.bindings);
      for (const parameter of nodeArray(node.params)) {
        collectBindingNames(parameter, parameterScope.bindings);
        if (isAstRecord(parameter)) visit(parameter, parameterScope);
      }

      const body = isAstRecord(node.body) ? node.body : null;
      if (body) {
        const bodyScope = createAstScope(parameterScope);
        collectDirectScopeBindings(body, bodyScope);
        collectVarScopeBindings(body, bodyScope);
        if (body.type === "BlockStatement") {
          for (const statement of nodeArray(body.body)) {
            if (isAstRecord(statement)) visit(statement, bodyScope);
          }
        } else {
          visit(body, bodyScope);
        }
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      if (isAstRecord(node.discriminant)) visit(node.discriminant, parentScope);
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of nodeArray(node.cases)) {
        if (isAstRecord(switchCase)) visit(switchCase, switchScope);
      }
      return;
    }

    if (
      (node.type === "BlockStatement" && node !== root) ||
      node.type === "StaticBlock" ||
      node.type === "TSModuleBlock"
    ) {
      scope = createAstScope(parentScope);
      collectDirectScopeBindings(node, scope);
      if (node.type === "StaticBlock" || node.type === "TSModuleBlock") {
        collectVarScopeBindings(node, scope);
      }
    } else if (node.type === "CatchClause") {
      scope = createAstScope(parentScope);
      collectBindingNames(node.param, scope.bindings);
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      scope = createAstScope(parentScope);
      collectLoopScopeBindings(node, scope);
    } else if (node.type === "ClassExpression" && node.id) {
      scope = createAstScope(parentScope);
      collectBindingNames(node.id, scope.bindings);
    }

    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = nodeArray(node.arguments);
      const argument = unwrapExpression(args[0]);
      const specifier = literalString(argument);
      if (
        isIdentifierNamed(callee, "require") &&
        !hasAstBinding(scope, "require") &&
        args.length === 1 &&
        argument &&
        hasRange(argument) &&
        specifier !== null &&
        isPackageSpecifier(specifier)
      ) {
        requires.push({ argument, specifier });
        return;
      }
    }

    forEachAstChild(node, (child) => visit(child, scope));
  }

  for (const statement of nodeArray(root.body)) {
    if (isAstRecord(statement)) visit(statement, rootScope);
  }
  return requires;
}

/**
 * Resolve literal package `require()` calls while Vite still knows they are
 * CommonJS references. `vite-plugin-commonjs` subsequently hoists each call
 * into a static import; without this pre-resolution, Vite sees an
 * `import-statement` and selects the package's `import` export condition. Use
 * Vite's explicit `isRequire` resolver because the dev plugin container does
 * not preserve a synthetic `kind: "require-call"` passed through `this.resolve`.
 */
type IdResolverFactory = typeof createIdResolver;
type CommonJsTransformFilter = (id: string) => boolean | undefined;

export function createRequireConditionResolutionPlugin(
  createResolver: IdResolverFactory = createIdResolver,
  commonjsTransformFilter?: CommonJsTransformFilter,
): Plugin {
  // Vite reuses this plugin instance across its RSC, SSR, and client
  // environments, so the synthetic identity has to resolve in each graph.
  // Entries are keyed by the query-free resolved file path and are therefore
  // bounded by the distinct conditional package targets seen by the app.
  const virtualTargets = new Map<string, { file: string; moduleType: SyntheticModuleType }>();
  let resolveImport: ReturnType<IdResolverFactory> | undefined;
  let resolveRequire: ReturnType<IdResolverFactory> | undefined;

  return {
    name: "vinext:require-condition-resolution",
    enforce: "pre",
    configResolved(config) {
      resolveImport = createResolver(config, { isRequire: false });
      resolveRequire = createResolver(config, { isRequire: true });
    },
    resolveId(source) {
      if (virtualTargets.has(source)) return source;
    },
    async load(id) {
      const target = virtualTargets.get(id);
      if (!target) return;
      this.addWatchFile(target.file);
      try {
        return {
          code: await readFile(target.file, "utf8"),
          moduleType: target.moduleType,
        };
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? Reflect.get(error, "code")
            : undefined;
        // Match Vite's filesystem loader: allow the normal load pipeline to
        // produce its contextual missing-file error for stale or proxy ids.
        if (code === "ENOENT" || code === "EISDIR") return;
        throw error;
      }
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: LITERAL_REQUIRE_RE },
      async handler(code, id) {
        const cleanId = stripViteModuleQuery(id);
        const commonjsDisposition = commonjsTransformFilter?.(cleanId);
        if (commonjsDisposition === false) return null;

        // Dependencies excluded from the CommonJS transform are normally
        // handled by Vite or plugin-rsc. In dev's RSC module runner, however,
        // unbundled ESM dependencies can contain literal require() calls
        // without a global require function. Lower those calls to import().
        if (commonjsDisposition !== true && cleanId.includes("node_modules")) {
          if (!isUnbundledServerDependency(this.environment, cleanId)) {
            return null;
          }
          if (/\.c[jt]s$/i.test(cleanId)) return null;

          const lang = scriptParserLanguage(id) ?? "jsx";
          let parsed = MODULE_KEYWORD_RE.test(code)
            ? parseProgramResult(cleanId, code, lang)
            : null;

          // A parse failure is left to Vite. Do not retry malformed ESM as
          // CommonJS or accidentally transform a syntax error.
          if (parsed === null && MODULE_KEYWORD_RE.test(code)) return null;

          if (!parsed?.module.hasModuleSyntax) {
            if (/\.js$/i.test(cleanId) && !canNodeImport(cleanId)) return null;
            parsed ??= parseProgramResult(cleanId, code, lang);
          }
          if (!parsed) return null;

          const program = isAstRecord(parsed.program) ? parsed.program : null;
          if (!program) return null;

          const esmRequires = collectESMRequires(program);
          if (esmRequires.length === 0) return null;

          return magicStringTransformResult(lowerESMRequires(code, program, esmRequires), {
            hires: "boundary",
            source: id,
          });
        }

        // Synthetic targets return true from the shared filter so their
        // nested conditional requires still recurse through the existing
        // conditional-export resolver.
        const requires = collectLiteralRequires(code, id);
        if (requires.length === 0 || !resolveImport || !resolveRequire) return null;

        const output = new MagicString(code);
        let changed = false;
        // Synthetic script modules intentionally pass through this transform
        // again so nested package require() calls retain their own conditions.
        for (const { argument, specifier } of requires) {
          const [requireResolution, importResolution] = await Promise.all([
            resolveRequire(this.environment, specifier, id),
            resolveImport(this.environment, specifier, id),
          ]);
          if (
            !requireResolution ||
            requireResolution === specifier ||
            !path.isAbsolute(stripViteModuleQuery(requireResolution))
          ) {
            continue;
          }
          const requirePath = stripViteModuleQuery(requireResolution);
          const importPath = importResolution
            ? stripViteModuleQuery(importResolution)
            : importResolution;
          if (requirePath === importPath) continue;

          const moduleType = syntheticModuleType(requirePath);
          const virtualId = `${requirePath}.vinext-require.${moduleType}`;
          virtualTargets.set(virtualId, { file: requirePath, moduleType });
          output.overwrite(argument.start, argument.end, JSON.stringify(virtualId));
          changed = true;
        }
        if (!changed) return null;
        return magicStringTransformResult(output, { hires: "boundary", source: id });
      },
    },
  };
}
