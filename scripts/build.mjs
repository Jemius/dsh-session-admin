/**
 * Build both halves of dsh-session-admin.
 *
 * Host  (lib/index.js):  plain ESM cordis plugin (apply/inject/name) - the
 *                        profile's Node loader imports it like any package.
 * Client (lib/client.js): a CJS-form bundle wrapped in the browser module
 *                        system's factory protocol
 *                        (window.__ModuleLoader__.load({id, factory})), with
 *                        the module-table seed words externalized and the
 *                        plugin-owned CSS inlined into a
 *                        <style data-plugin="dsh-session-admin"> tag (the
 *                        loader inventories it for HMR teardown).
 *
 * Rebuild with `npm run build`; `npm run build` is also the `prepare` hook, so
 * a git install builds itself.
 */
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
await mkdir(resolve(root, 'lib'), { recursive: true })

// ── host half ───────────────────────────────────────────────────────────────
await build({
  entryPoints: [resolve(root, 'src/host/index.ts')],
  outfile: resolve(root, 'lib/index.js'),
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  bundle: true,
  packages: 'external',
  logLevel: 'info',
})

// ── client half ─────────────────────────────────────────────────────────────
/**
 * The shell's module table, mirrored from the platform's single source of
 * truth (`packages/client/web/src/platform.ts` -> PLATFORM_MODULES). Every
 * entry MUST stay in sync with it:
 *
 * - a seed word that is MISSING here gets bundled into this artifact as a
 *   private copy, so a later import of it would silently break shared identity
 *   (two Reacts, two stores) instead of failing loudly;
 * - an entry listed but never imported costs nothing, because esbuild only
 *   rewrites specifiers the bundle actually reaches.
 *
 * `react/jsx-runtime` is here for the automatic JSX transform; the CSS module
 * is a build-time loader, not a runtime module.
 */
const platformModules = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const result = await build({
  entryPoints: [resolve(root, 'src/client/index.tsx')],
  outfile: resolve(root, 'lib/client.js'),
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  bundle: true,
  jsx: 'automatic',
  loader: { '.module.css': 'local-css' },
  external: platformModules,
  write: false,
  logLevel: 'info',
})

const jsOutput = result.outputFiles.find(file => file.path.endsWith('client.js'))
const cssOutput = result.outputFiles.find(file => file.path.endsWith('.css'))
if (jsOutput === undefined) throw new Error('build: client bundle produced no JS output')
const cssText = cssOutput?.text ?? ''

const body = jsOutput.text.replace(/\/\/# sourceMappingURL=.*$/m, '')

const clientBundle = [
  'window.__ModuleLoader__.load({',
  '  id: "dsh-session-admin",',
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  '    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
  `    var __DSM_CSS_TEXT__ = ${JSON.stringify(cssText)};`,
  '    (function () {',
  '      if (typeof document !== "undefined" && document.querySelector(\'style[data-plugin-css="dsh-session-admin/styles.module.css"]\') === null) {',
  '        var tag = document.createElement("style");',
  '        tag.dataset.plugin = "dsh-session-admin";',
  '        tag.dataset.pluginCss = "dsh-session-admin/styles.module.css";',
  '        tag.textContent = __DSM_CSS_TEXT__;',
  '        document.head.appendChild(tag);',
  '      }',
  '    })();',
  body,
  '    return module.exports;',
  '  }',
  '});',
  '',
].join('\n')

await writeFile(resolve(root, 'lib/client.js'), clientBundle)
console.log(`dsh-session-admin: built lib/index.js and lib/client.js (css ${cssText.length} chars)`)
