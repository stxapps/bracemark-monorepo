// EVERY ROUTE UNDER A DRAWER OR TABS LAYOUT IS DECLARED IN THAT LAYOUT.
//
// From SDK 58, expo-router still registers every file in a navigator's folder
// but draws only the routes the layout names as `<Drawer.Screen name="…" />`
// (or `Tabs.Screen` / `NativeTabs.Trigger`). Stack is unaffected. An undeclared
// route is a blank pane on device. Typecheck and lint pass, and the only sign is
// a dev-mode Metro warning. The links screen shipped blank that way in the
// first SDK 58 build (docs/expo-dependencies.md, the ⚠ on declaring every
// route). This spec reads the layouts and the route files from disk and makes
// the two lists agree, so a new route file without its line fails here.
//
// Static on purpose: rendering expo-router's navigators under jest needs the
// whole native stack mocked, and what can drift is the source, not the router.

import * as fs from 'node:fs';
import * as path from 'node:path';

const APP_DIR = path.join(__dirname, '..', 'app');
const ROUTE_FILE = /\.(tsx|ts|jsx|js)$/;
const NAVIGATOR = /<(Drawer|Tabs|NativeTabs)[\s>]/;
const DECLARED =
  /<(?:Drawer\.Screen|Tabs\.Screen|NativeTabs\.Trigger)\b[^>]*?\bname=["']([^"']+)["']/g;

/** The route names expo-router gives the files in `dir`, as a navigator there sees them. */
export function routeNames(dir: string, prefix = ''): string[] {
  const names: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const sub = path.join(dir, entry.name);
      const hasLayout = fs.readdirSync(sub).some((f) => /^_layout\./.test(f));
      // A folder with its own layout is ONE route of this navigator; one without
      // contributes its files, each under the folder's name.
      if (hasLayout) names.push(`${prefix}${entry.name}`);
      else names.push(...routeNames(sub, `${prefix}${entry.name}/`));
      continue;
    }
    if (!ROUTE_FILE.test(entry.name)) continue;
    // `_layout` is the navigator itself; `+not-found`, `+html` and the rest are
    // special files, not screens. Specs and declaration files are not routes.
    if (/^[_+]/.test(entry.name) || /\.(spec|test|d)\.[jt]sx?$/.test(entry.name)) continue;
    // `name.ios.tsx` and `name.tsx` are the same route.
    names.push(
      `${prefix}${entry.name.replace(ROUTE_FILE, '').replace(/\.(ios|android|native|web)$/, '')}`,
    );
  }
  return [...new Set(names)].sort();
}

/** The route names a layout's source declares as screens. */
export function declaredNames(source: string): string[] {
  return [...new Set([...source.matchAll(DECLARED)].map((m) => m[1]))].sort();
}

/** Every `_layout` under `dir` that renders a Drawer or Tabs navigator. */
function navigatorLayouts(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...navigatorLayouts(full));
    else if (/^_layout\.[jt]sx?$/.test(entry.name) && NAVIGATOR.test(fs.readFileSync(full, 'utf8')))
      found.push(full);
  }
  return found.sort();
}

const layouts = navigatorLayouts(APP_DIR);

test('finds the Drawer layouts it guards', () => {
  // If this list ever comes back empty, the detection broke, and every check
  // below would pass for nothing.
  expect(layouts.map((f) => path.relative(APP_DIR, f))).toEqual(
    expect.arrayContaining([
      path.join('(app)', 'links', '_layout.tsx'),
      path.join('(app)', 'settings', '_layout.tsx'),
    ]),
  );
});

test.each(layouts.map((f) => [path.relative(APP_DIR, f), f]))(
  '%s declares exactly the routes in its folder',
  (_name, file) => {
    const declared = declaredNames(fs.readFileSync(file, 'utf8'));
    const routes = routeNames(path.dirname(file));
    // Missing from `declared`: a route that renders blank. Extra in `declared`: a
    // screen whose file was renamed or removed.
    expect(declared).toEqual(routes);
  },
);

// The two helpers against the shape that shipped blank: a Drawer with no children.
test('a Drawer with no declared screens is caught', () => {
  expect(declaredNames('<Drawer screenOptions={{ headerShown: false }} />')).toEqual([]);
  expect(
    declaredNames(`<Drawer>
      <Drawer.Screen name="index" />
      <Drawer.Screen
        name="[section]"
        options={{ title: 'x' }}
      />
    </Drawer>`),
  ).toEqual(['[section]', 'index']);
});
