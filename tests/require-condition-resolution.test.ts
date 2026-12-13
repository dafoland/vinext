import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createRequireConditionResolutionPlugin,
  isConditionalRequireScriptModuleId,
} from "../packages/vinext/src/plugins/require-condition-resolution.js";

// Ported from Next.js: test/e2e/app-dir/client-module-with-package-type/index.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/client-module-with-package-type/index.test.ts

type TestResolve = (
  specifier: string,
  importer: string,
  isRequire: boolean,
) => Promise<string | undefined>;
type TestFilter = (id: string) => boolean | undefined;

function createPlugin(
  resolve: TestResolve,
  filter: TestFilter = (id) => (isConditionalRequireScriptModuleId(id) ? true : undefined),
) {
  const createResolver = vi.fn(
    (_config: unknown, options?: { isRequire?: boolean }) =>
      (_environment: unknown, specifier: string, importer?: string) =>
        resolve(specifier, importer ?? "", options?.isRequire === true),
  );
  const plugin = createRequireConditionResolutionPlugin(createResolver as never, filter);
  const configResolved = plugin.configResolved;
  if (typeof configResolved !== "function") throw new Error("missing configResolved hook");
  void configResolved.call({} as never, {} as never);
  return plugin;
}

function createTransform(resolve: TestResolve, filter?: TestFilter) {
  const hook = createPlugin(resolve, filter).transform;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  return handler!.bind({ environment: {} } as never) as (
    code: string,
    id: string,
  ) => Promise<{ code: string } | null>;
}

function createESMTransform(environmentOverrides?: Record<string, unknown>) {
  const plugin = createPlugin(
    vi.fn(async () => undefined),
    () => undefined,
  );
  const hook = plugin.transform;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  const environment = {
    mode: "dev",
    config: {
      cacheDir: "/app/node_modules/.vite",
      dev: { moduleRunnerTransform: true },
      plugins: [],
    },
    ...environmentOverrides,
  };
  return handler!.bind({ environment } as never) as (
    code: string,
    id: string,
  ) => Promise<{ code: string } | null>;
}

/** Execute transformed ESM with mocked dynamic imports. */
const AsyncFunction = (async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

async function evaluateESM(code: string, modules: Record<string, () => Promise<object>>) {
  const loads: string[] = [];
  const body = code
    .replaceAll("import(", "__import(")
    .replace("export function read", "function read");
  const module = new AsyncFunction("__import", `${body}\nreturn read;`);
  const read = (await module((target: string) => {
    loads.push(target);
    return modules[target]?.() ?? Promise.reject(new Error(`Cannot find module '${target}'`));
  })) as () => unknown;
  return { read, loads };
}

describe("vinext:require-condition-resolution", () => {
  it("pre-resolves package require calls with the require import kind", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const transform = createTransform(resolve);

    const result = await transform(
      `const Library = require("library");\nexport default Library;`,
      "/app/page.tsx",
    );

    expect(resolve).toHaveBeenCalledWith("library", "/app/page.tsx", true);
    expect(resolve).toHaveBeenCalledWith("library", "/app/page.tsx", false);
    expect(result?.code).toContain(
      'require("/app/node_modules/library/index.cjs.vinext-require.js")',
    );
  });

  it("skips ordinary node_modules that the CommonJS transform ignores", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/nested/index.cjs");
    const transform = createTransform(resolve);

    expect(
      await transform(
        `module.exports = require("nested");`,
        "/app/node_modules/dependency/index.js",
      ),
    ).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(["cjs", "cts"])(
    "skips project .%s files that the CommonJS transform ignores",
    async (extension) => {
      const resolve = vi.fn(async () => "/app/node_modules/library/index.cjs");
      const filter = vi.fn((id: string) =>
        /\.c[jt]s$/i.test(id) && !id.includes("node_modules") ? false : undefined,
      );
      const transform = createTransform(resolve, filter);

      expect(
        await transform(`module.exports = require("library");`, `/app/config.${extension}`),
      ).toBeNull();
      expect(filter).toHaveBeenCalledWith(`/app/config.${extension}`);
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it("resolves import and require branches independently", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const transform = createTransform(resolve);

    const result = await transform(
      `import Library from "library";\nconst RequiredLibrary = require("library");`,
      "/app/page.tsx",
    );

    expect(result?.code).toContain('import Library from "library"');
    expect(result?.code).toContain(
      'require("/app/node_modules/library/index.cjs.vinext-require.js")',
    );
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("does not rewrite a lexically bound require function", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/library/index.cjs");
    const transform = createTransform(resolve);

    const result = await transform(
      `function load(require: (id: string) => unknown) { return require("library"); }`,
      "/app/page.ts",
    );

    expect(result).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("leaves relative, external, and unresolved requires unchanged", async () => {
    const resolve = vi.fn(async (specifier: string) => {
      if (specifier === "external") return specifier;
      return undefined;
    });
    const transform = createTransform(resolve);

    const result = await transform(
      `require("./local"); require("external"); require("missing");`,
      "/app/page.js",
    );

    expect(result).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(4);
  });

  it("leaves packages with the same import and require entry untouched", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/library/index.js");
    const transform = createTransform(resolve);

    const result = await transform(`require("library");`, "/app/page.js");

    expect(result).toBeNull();
  });

  it("ignores query-only differences for the same resolved entry", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? "/app/node_modules/library/index.js?require"
        : "/app/node_modules/library/index.js?import",
    );
    const transform = createTransform(resolve);

    const result = await transform(`require("library");`, "/app/page.js");

    expect(result).toBeNull();
  });

  it("loads the selected CJS source through its synthetic JavaScript identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-"));
    try {
      const target = path.join(root, "index.cjs");
      await writeFile(target, `"use client"; module.exports = () => "cjs";\n`);
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : `${target}.mjs`,
        ),
      );
      const transformHook = plugin.transform;
      const transformHandler =
        typeof transformHook === "function" ? transformHook : transformHook?.handler;
      if (!transformHandler) throw new Error("missing transform hook");
      const transform = transformHandler.bind({ environment: {} } as never) as (
        code: string,
        id: string,
      ) => Promise<{ code: string }>;

      const transformed = await transform(`require("library");`, path.join(root, "page.tsx"));
      const virtualId = `${target}.vinext-require.js`;
      expect(transformed.code).toContain(JSON.stringify(virtualId));

      const resolveId = plugin.resolveId;
      expect(typeof resolveId).toBe("function");
      expect(await (resolveId as Function).call({} as never, virtualId)).toBe(virtualId);

      const addWatchFile = vi.fn();
      const load = plugin.load;
      expect(typeof load).toBe("function");
      expect(await (load as Function).call({ addWatchFile } as never, virtualId)).toEqual({
        code: `"use client"; module.exports = () => "cjs";\n`,
        moduleType: "js",
      });
      expect(addWatchFile).toHaveBeenCalledWith(target);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rewrites nested package requires in synthetic targets", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const transform = createTransform(resolve);

    const outer = await transform(`module.exports = require("outer");`, "/app/page.tsx");
    const outerId = "/app/node_modules/outer/index.cjs.vinext-require.js";
    expect(outer?.code).toContain(JSON.stringify(outerId));

    const inner = await transform(`module.exports = require("inner");`, outerId);
    expect(inner?.code).toContain(
      JSON.stringify("/app/node_modules/inner/index.cjs.vinext-require.js"),
    );
  });

  it("preserves JSON module typing for a conditional require target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-json-"));
    try {
      const target = path.join(root, "data.json");
      await writeFile(target, `{"condition":"require"}\n`);
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : path.join(root, "data.js"),
        ),
      );
      const transformHook = plugin.transform;
      const transformHandler =
        typeof transformHook === "function" ? transformHook : transformHook?.handler;
      if (!transformHandler) throw new Error("missing transform hook");
      const transformed = await transformHandler.call(
        { environment: {} } as never,
        `require("library");`,
        path.join(root, "page.tsx"),
      );
      const virtualId = `${target}.vinext-require.json`;
      const transformedCode =
        typeof transformed === "string" ? transformed : (transformed?.code ?? "");
      expect(transformedCode).toContain(JSON.stringify(virtualId));

      const load = plugin.load;
      expect(typeof load).toBe("function");
      expect(await (load as Function).call({ addWatchFile: vi.fn() } as never, virtualId)).toEqual({
        code: `{"condition":"require"}\n`,
        moduleType: "json",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lowers module-level literal requires in unbundled ESM dependencies", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nconst fs = require("node:fs");\nexport { fs };`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain('__vinext_require__(await import("node:fs"))');
    expect(result?.code).toContain("export { fs }");
    expect(result?.code).toContain("function __vinext_require__");
  });

  it("keeps function-level requires lazy and preserves rejected imports", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nexport function read() { return require("node:fs"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain(
      'const __vinext_require_0__ = await __vinext_require_load__(import("node:fs"));',
    );
    expect(result?.code).toContain("return __vinext_require_0__()");
    expect(result?.code).toContain(
      "return load.then((m) => () => __vinext_require__(m), (error) => () => { throw error; });",
    );
  });

  it("preserves shebang and directives while placing required loads correctly", async () => {
    const transform = createESMTransform();
    const result = await transform(
      [
        `#!/usr/bin/env node`,
        `"use client"`,
        `import.meta.url;`,
        `const path = require("node:path");`,
        `export function read() { return require("./data.json"); }`,
        `export class Example { static value = require("./static.js"); }`,
      ].join("\n"),
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();
    const code = result!.code;
    expect(code.indexOf("#!/usr/bin/env node")).toBe(0);
    expect(code.indexOf('"use client"')).toBeLessThan(code.indexOf("const __vinext_require_"));
    expect(code).toContain('__vinext_require__(await import("node:path"))');
    expect(code).toContain("return __vinext_require_0__()");
    expect(code).toContain("static value = __vinext_require_1__()");
  });

  it("executes lazy requires with CommonJS interop and preserved load errors", async () => {
    const transform = createESMTransform();
    const result = await transform(
      [
        `export function read() {`,
        `  let missing = "fallback";`,
        `  try { missing = require("missing"); } catch (error) { missing = error.message; }`,
        `  return { missing, cjs: require("cjs"), esm: require("esm") };`,
        `}`,
      ].join("\n"),
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const cjs = { named: "named" };
    const esm = { default: "default", named: "named" };
    const { read, loads } = await evaluateESM(result!.code, {
      cjs: async () => ({ default: cjs, named: "named" }),
      esm: async () => esm,
    });

    expect(read()).toEqual({
      missing: "Cannot find module 'missing'",
      cjs,
      esm,
    });
    expect(loads).toEqual(["missing", "cjs", "esm"]);
  });

  it("chooses helper names that do not collide with dependency identifiers", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `const __vinext_require_0__ = 1;\nexport function read() { return require("x"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain(
      'const __vinext_require_$0__ = await __vinext_require_$load__(import("x"));',
    );
    expect(result?.code).toContain("const __vinext_require_0__ = 1;");
  });

  it("does not transform a lexically shadowed require in an ESM dependency", async () => {
    const transform = createESMTransform();
    const code = `import.meta.url;\nexport function read(require) { return require("node:fs"); }`;

    expect(await transform(code, "/app/node_modules/example/index.mjs")).toBeNull();
  });

  it("defers same-package instance-field requires until after class evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nexport class Example { value = require("./local.js"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain("value = __vinext_require_0__()");
    expect(result).toBeDefined();
    expect(result!.code.indexOf("class Example")).toBeLessThan(
      result!.code.indexOf("const __vinext_require_0__ = await"),
    );
  });

  it("skips the Vite dependency cache and Vitest environments", async () => {
    const cacheTransform = createESMTransform();
    const vitestTransform = createESMTransform({
      config: {
        cacheDir: "/app/node_modules/.vite",
        dev: { moduleRunnerTransform: true },
        plugins: [{ name: "vitest:mock" }],
      },
    });
    const code = `import.meta.url;\nexport const fs = require("node:fs");`;

    expect(await cacheTransform(code, "/app/node_modules/.vite/deps/example.mjs")).toBeNull();
    expect(await vitestTransform(code, "/app/node_modules/example/index.mjs")).toBeNull();
  });

  it("defers stale synthetic targets to Vite's contextual load error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-stale-"));
    try {
      const target = path.join(root, "missing.cjs");
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : path.join(root, "index.mjs"),
        ),
      );
      const transformHook = plugin.transform;
      const transformHandler =
        typeof transformHook === "function" ? transformHook : transformHook?.handler;
      if (!transformHandler) throw new Error("missing transform hook");
      await transformHandler.call(
        { environment: {} } as never,
        `require("library");`,
        path.join(root, "page.tsx"),
      );

      const load = plugin.load;
      expect(typeof load).toBe("function");
      expect(
        await (load as Function).call(
          { addWatchFile: vi.fn() } as never,
          `${target}.vinext-require.js`,
        ),
      ).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
