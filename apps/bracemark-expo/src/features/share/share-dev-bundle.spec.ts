/**
 * @jest-environment ./src/testing/node-environment.js
 */

// The iOS share extension's bundle request, as metro.config.js rewrites it
// (docs/share-sheet.md, _the share extension has almost no memory to spare_).
//
// A Debug build's share extension asks Metro for a dev bundle, and that bundle
// does not fit under the extension's 120 MB cap on an iPhone 12: the sheet was
// killed on its first render with no error anywhere. The config rewrites ONLY
// the share extension's requests (tagged `shareExtension=true` by its
// controller, ShareViewController) to a minified production bundle with no
// `transform.bytecode` — which would skip minification and serve 8 MB of text.
// Every way this breaks is silent until a device: a rewrite that stops matching
// serves the dev bundle again; one that matches too much serves the APP a
// production bundle (no LogBox, no Fast Refresh) in every dev session.
//
// The real config is loaded, wrappers and all, so a reorder of them (Uniwind
// replacing `server`, say) fails here.

// Uniwind's Metro wrapper loads @tailwindcss/node, which registers a Node ESM
// loader hook at load (`Module.register?.(…)`, a cache for importing Tailwind
// configs). Jest from 30.4 refuses `module.register` in a sandbox — it would
// attach to the loader running jest itself — and throws. Nothing here imports a
// Tailwind config, so the sandbox's `module` (one shim per test file, which the
// config's `require('module')` gets too) drops the method, and the optional call
// is skipped exactly as on a Node that has no `register`.
(require('module') as { register?: unknown }).register = undefined;

type RewriteRequestUrl = (url: string) => string;

const ORIGINAL_ENV = process.env.BRACEMARK_SHARE_DEV_BUNDLE;

function loadRewrite(devBundle?: '1'): RewriteRequestUrl {
  if (devBundle) process.env.BRACEMARK_SHARE_DEV_BUNDLE = devBundle;
  else delete process.env.BRACEMARK_SHARE_DEV_BUNDLE;
  let rewrite: RewriteRequestUrl | undefined;
  jest.isolateModules(() => {
    rewrite = jest.requireActual<{ server: { rewriteRequestUrl: RewriteRequestUrl } }>(
      '../../../metro.config.js',
    ).server.rewriteRequestUrl;
  });
  if (!rewrite) throw new Error('metro.config.js exports no server.rewriteRequestUrl');
  return rewrite;
}

afterAll(() => {
  if (ORIGINAL_ENV === undefined) delete process.env.BRACEMARK_SHARE_DEV_BUNDLE;
  else process.env.BRACEMARK_SHARE_DEV_BUNDLE = ORIGINAL_ENV;
});

const params = (url: string) => new URL(url, 'http://localhost').searchParams;

// What the controller sends from a Debug build, in both shapes Metro hands the
// rewriter: a path, and a full URL.
const SHARE_PATH = '/index.bundle?platform=ios&dev=true&minify=false&shareExtension=true';
const SHARE_URL =
  'http://192.168.1.5:8081/index.bundle?platform=ios&dev=true&minify=false&shareExtension=true&transform.bytecode=1';
const APP_PATH = '/index.bundle?platform=ios&dev=true&minify=false&app=com.bracemark.app';

describe('a Debug build’s share extension', () => {
  const rewrite = loadRewrite();

  it('gets the share entry, as a minified production bundle', () => {
    const out = rewrite(SHARE_PATH);
    expect(out.startsWith('/index.share.bundle?')).toBe(true);
    expect(params(out).get('dev')).toBe('false');
    expect(params(out).get('minify')).toBe('true');
    expect(params(out).get('shareExtension')).toBe('true');
  });

  it('never gets a bytecode request, and is bundled for Hermes', () => {
    const out = rewrite(SHARE_URL);
    expect(params(out).has('transform.bytecode')).toBe(false);
    expect(params(out).get('transform.engine')).toBe('hermes');
  });

  // Metro passes either; the answer has to come back in the shape it came in.
  it('hands a full URL back as a full URL, on the same host', () => {
    const out = rewrite(SHARE_URL);
    expect(out.startsWith('http://192.168.1.5:8081/index.share.bundle?')).toBe(true);
  });
});

it('leaves the app’s own requests alone', () => {
  const rewrite = loadRewrite();
  expect(rewrite(APP_PATH)).toBe(APP_PATH);
});

// The simulator enforces no cap, so a developer can ask for the dev bundle back
// (LogBox, console relay) — and still never a bytecode one.
// THE SHARE BUNDLE NEVER LOADS react-native-worklets (metro.config.js). From SDK
// 58 the extension links Worklets' native module (Reanimated's pod brings it), so
// nitro's optional require of it would build a second Hermes runtime under the
// extension's 120 MB cap — and nothing fails until a phone runs out of memory.
type Resolution = { type: string; filePath?: string };
type ResolveRequest = (
  context: {
    customResolverOptions: Record<string, string>;
    originModulePath: string;
    resolveRequest: ResolveRequest;
  },
  moduleName: string,
  platform: string | null,
) => Resolution;

const ORIGINAL_ENTRY = process.env.ENTRY_FILE;

function loadResolve(entryFile?: string): ResolveRequest {
  if (entryFile) process.env.ENTRY_FILE = entryFile;
  else delete process.env.ENTRY_FILE;
  let resolve: ResolveRequest | undefined;
  jest.isolateModules(() => {
    resolve = jest.requireActual<{ resolver: { resolveRequest: ResolveRequest } }>(
      '../../../metro.config.js',
    ).resolver.resolveRequest;
  });
  if (ORIGINAL_ENTRY === undefined) delete process.env.ENTRY_FILE;
  else process.env.ENTRY_FILE = ORIGINAL_ENTRY;
  if (!resolve) throw new Error('metro.config.js exports no resolver.resolveRequest');
  return resolve;
}

// Metro's own resolution, as the chain's last link sees it.
const metroDefault: ResolveRequest = (_context, moduleName) => ({
  type: 'sourceFile',
  filePath: `/node_modules/${moduleName}/index.js`,
});
// The requiring file: Uniwind's resolver, the outermost link, reads it.
const context = (options: Record<string, string> = {}) => ({
  customResolverOptions: options,
  originModulePath: '/repo/node_modules/react-native-nitro-modules/lib/commonjs/index.js',
  resolveRequest: metroDefault,
});

describe('react-native-worklets', () => {
  it('is tagged on the share extension’s dev request, for the resolver to read', () => {
    expect(params(loadRewrite()(SHARE_PATH)).get('resolver.shareBundle')).toBe('1');
    expect(params(loadRewrite('1')(SHARE_URL)).get('resolver.shareBundle')).toBe('1');
  });

  it('resolves empty in the dev server’s share bundle', () => {
    const resolve = loadResolve();
    expect(resolve(context({ shareBundle: '1' }), 'react-native-worklets', 'ios')).toEqual({
      type: 'empty',
    });
  });

  it('resolves empty in a Release build’s share bundle, by its entry', () => {
    const resolve = loadResolve('/repo/apps/bracemark-expo/index.share.js');
    expect(resolve(context(), 'react-native-worklets', 'ios')).toEqual({ type: 'empty' });
  });

  it('resolves for real in the app’s bundle, and nothing else changes in the share one', () => {
    const resolve = loadResolve('/repo/apps/bracemark-expo/index.js');
    expect(resolve(context(), 'react-native-worklets', 'ios').type).toBe('sourceFile');
    expect(resolve(context({ shareBundle: '1' }), 'react-native-quick-crypto', 'ios').type).toBe(
      'sourceFile',
    );
  });
});

it('serves the share extension a dev bundle when BRACEMARK_SHARE_DEV_BUNDLE=1', () => {
  const rewrite = loadRewrite('1');
  const out = rewrite(SHARE_URL);
  expect(out).toContain('/index.share.bundle?');
  expect(params(out).get('dev')).toBe('true');
  expect(params(out).get('minify')).toBe('false');
  expect(params(out).has('transform.bytecode')).toBe(false);
});
