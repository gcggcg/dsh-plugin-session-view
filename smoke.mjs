// Headless smoke harness for dsh-plugin-session-view/client.js
// Runs the browser bundle with a stub module loader, stub React, and stub Cordis
// context, then exercises apply(), the header-utilities registration, the data
// loader, the toggle actions, and every render branch.
// Run with: node session-plugin-view/smoke.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';

// Resolve the bundle from this file so the harness works from any checkout path.
const CLIENT = fileURLToPath(new URL('./client.js', import.meta.url));
const source = fs.readFileSync(CLIENT, 'utf8');

let captured;
const sandbox = {
  window: {
    __ModuleLoader__: { load: (row) => { captured = row; } },
    __DSH_BOOT__: { release: { version: '0.4.0-rc.2' } },
  },
  console,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'client.js' });

assert.ok(captured, 'bundle called __ModuleLoader__.load');
const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'));
assert.equal(captured.id, manifest.name, 'client module id equals the package name (the loader resolves bundles by package name)');

// ---- React stub: enough to call components outside a renderer --------------
function createReact() {
  const slots = [];
  let cursor = 0;
  return {
    slots,
    reset: () => { cursor = 0; },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (next) => {
        slots[index] = typeof next === 'function' ? next(slots[index]) : next;
      }];
    },
    useEffect: () => { cursor++; },
    useLayoutEffect: () => { cursor++; },
    useMemo: (factory) => { cursor++; return factory(); },
    useRef: () => { const index = cursor++; if (!(index in slots)) slots[index] = { current: null }; return slots[index]; },
  };
}

const React = createReact();
const ReactDOM = { createPortal: (element) => element };
const required = new Set();
const factoryRequire = (specifier) => {
  required.add(specifier);
  if (specifier === 'react') return React;
  if (specifier === 'react-dom') return ReactDOM;
  throw new Error(`unexpected require: ${specifier}`);
};

const client = captured.factory(factoryRequire);
assert.deepEqual(
  client.inject,
  ['slots', 'locale', 'remote', 'remote:pluginInventory', 'remote:skills', 'remote:pluginManager', 'remote:connectors', 'sessions'],
  'client inject roster',
);

// Regression guard: Cordis 4.3 resolves a generated Remote namespace through a
// namespaced `remote:<namespace>` service key, while the bundle still reads it
// as `ctx.remote.<namespace>`. Every namespace read must be declared with the
// colon form; the dotted form is the legacy spelling and no longer grants access.
// `remote.$stream` is a method on the root remote service, not a generated
// remote namespace, so it does not belong in the injection roster.
const remoteReads = new Set(
  [...source.matchAll(/(?<![\w$])remote\.([A-Za-z_$][\w$]*)/g)]
    .map((match) => match[1])
    .filter((name) => !name.startsWith('$')),
);
assert.ok(remoteReads.size > 0, 'the bundle reads at least one remote namespace');
for (const namespace of remoteReads) {
  assert.ok(
    client.inject.includes(`remote:${namespace}`),
    `inject declares remote:${namespace} (read by client.js)`,
  );
  assert.ok(
    !client.inject.includes(`remote.${namespace}`),
    `inject does not use legacy dotted key remote.${namespace}`,
  );
}

// ---- Cordis context stub --------------------------------------------------
const registrations = [];
const effects = [];
const dictionaries = [];
const ctx = {
  effect: (factory) => { effects.push(factory); },
  locale: {
    register: (ns, dicts) => { dictionaries.push({ ns, dicts }); return () => {}; },
    bind: (ns) => (key, params) => (params === undefined ? `[${ns}.${key}]` : `[${ns}.${key}:${JSON.stringify(params)}]`),
    resolveText: (value) => (typeof value === 'string' ? value : value?.['zh-CN'] ?? value?.en ?? Object.values(value ?? {})[0] ?? ''),
  },
  slots: {
    inject: (slotName, callback) => { effects.push(() => callback()); },
    register: (options, Component) => { registrations.push({ options, Component }); return () => {}; },
  },
  remote: {},
  sessions: {},
};

client.apply(ctx);
for (const effect of effects) effect();

// ---- stylesheet effect (browser document stub) ----------------------------
const appended = [];
const fakeDocument = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '', remove() { this.removed = true; } }),
  head: { appendChild: (tag) => appended.push(tag) },
};
const styleEffects = [];
const styleCtx = {
  effect: (factory) => { styleEffects.push(factory); },
  locale: { register: () => () => {}, bind: () => () => '', resolveText: (value) => value },
  slots: { inject: () => {}, register: () => () => {} },
  remote: {},
  sessions: {},
};
const previousGlobal = globalThis.document;
sandbox.document = fakeDocument;
globalThis.document = fakeDocument;
client.apply(styleCtx);
for (const effect of styleEffects) effect();
globalThis.document = previousGlobal;
delete sandbox.document;
assert.equal(appended.length, 1, 'one stylesheet tag appended');
assert.equal(appended[0].dataset.plugin, 'session-plugin-view');
assert.ok(appended[0].textContent.includes('.spv-trigger'), 'stylesheet carries the trigger rules');
assert.ok(appended[0].textContent.includes('.spv-panel'), 'stylesheet carries the popover rules');
assert.ok(appended[0].textContent.includes('.spv-switch'), 'stylesheet carries the switch rules');
assert.ok(appended[0].textContent.includes('.spv-star'), 'stylesheet carries the GitHub star rules');

assert.equal(dictionaries.length, 1, 'one dictionary namespace registered');
const dict = dictionaries[0];
assert.equal(dict.ns, 'sessionPluginView');
assert.deepEqual(Object.keys(dict.dicts).sort(), ['en', 'zh']);
assert.deepEqual(
  Object.keys(dict.dicts.zh).sort(),
  Object.keys(dict.dicts.en).sort(),
  'zh and en dictionaries carry the same keys',
);

assert.equal(registrations.length, 1, 'one slot registration');
const registration = registrations[0];
assert.equal(registration.options.name, 'conversation.session.header.utilities');
assert.equal(registration.options.id, 'session-plugin-view');
assert.equal(registration.options.locale, 'sessionPluginView');
assert.equal(typeof registration.options.inject, 'function');

// ---- Data path ------------------------------------------------------------
const presetRows = [
  { entryId: 'include:tool-bash', moduleName: '@deepseek-ai/dsh-tool-bash', enabled: true, fiberPhase: 'active', meta: { title: { en: 'Shell', 'zh-CN': '命令行' }, description: { en: 'Runs shell commands.', 'zh-CN': '执行命令。' } } },
  { entryId: 'include:tool-web', moduleName: '@deepseek-ai/dsh-tool-web', enabled: true, fiberPhase: 'active' },
  { entryId: 'include:tool-todo', moduleName: '@deepseek-ai/dsh-tool-todo', enabled: false, fiberPhase: null },
  { entryId: 'include:tool-goal', moduleName: '@deepseek-ai/dsh-tool-goal', enabled: true, fiberPhase: 'failed', meta: { error: 'boom' } },
  { entryId: 'include:mcp-native-preset', moduleName: '@deepseek-ai/dsh-mcp-manager/server', enabled: true, fiberPhase: 'active' },
  { entryId: 'include:mcp-github', moduleName: '@deepseek-ai/dsh-mcp-client', enabled: true, fiberPhase: 'active' },
];
const inventory = {
  entries: [
    { entryId: 'include:ui-theme', moduleName: '@deepseek-ai/dsh-client-ui-theme', enabled: true, fiberPhase: 'active', meta: {} },
  ],
  agentPresets: [
    { id: 'standard', name: 'Standard', isDefault: true, rows: presetRows },
    { id: 'minimal', rows: [] },
  ],
};
const pluginRows = [
  { entryId: 'include:mcp-github', moduleName: '@deepseek-ai/dsh-mcp-client', enabled: true, fiberPhase: 'active', patchId: 'mcp-github', meta: { title: { en: 'GitHub MCP', 'zh-CN': 'GitHub MCP' }, description: { zh: '仓库与 issue 读取' } } },
  { entryId: 'include:mcp-native', moduleName: '@deepseek-ai/dsh-mcp-manager/server', enabled: true, fiberPhase: 'active', patchId: 'mcp-native', meta: { title: { en: 'Native MCP', zh: '原生 MCP' }, description: { zh: '托管 MCP' } } },
  { entryId: 'include:mcp-web', moduleName: '@deepseek-ai/dsh-mcp-client', enabled: false, fiberPhase: null, readOnlyReason: 'management-required', meta: { title: 'Web MCP' } },
  { entryId: 'include:tool-plugin-manager', moduleName: '@deepseek-ai/dsh-plugin-manager/tools', enabled: false, fiberPhase: null, patchId: 'tool-plugin-manager' },
];
const bundles = [
  { name: 'dsh-plugin-whale-pet', enabled: true, installed: true, availability: 'profile', version: '0.2.9', rows: [{ rowId: 'whale' }], meta: { title: 'Whale Pet', description: 'Desktop pet' } },
  { name: '@xbzbing/dsh-git-panel', enabled: false, installed: true, availability: 'profile', version: '1.9.3', rows: [{ rowId: 'git' }], meta: {} },
  { name: '@deepseek-ai/dsh-base', enabled: true, installed: false, availability: 'installation', rows: [], readOnlyReason: 'management-required' },
  {
    name: '@deepseek-ai/dsh-dingtalk',
    official: true,
    enabled: true,
    installed: true,
    availability: 'profile',
    version: '0.4.0-rc.2',
    rows: [{ rowId: 'dingtalk' }],
    meta: {
      title: { 'zh-CN': '钉钉', en: 'DingTalk' },
      description: { 'zh-CN': '在对话中使用钉钉的日程、待办与消息。', en: 'Use DingTalk in conversations.' },
      icon: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    },
  },
];

let skillsCalls = 0;
const toggleCalls = [];
ctx.remote = {
  pluginInventory: { list: async () => ({ ok: true, value: inventory }) },
  skills: {
    list: async () => {
      skillsCalls++;
      return { ok: true, value: { skills: [
        { name: 'office', description: 'Word and Excel work.', modelInvocable: true, path: 'x' },
        { name: 'hidden', description: 'Manual only.', modelInvocable: false },
        { name: 'broken' },
      ] } };
    },
  },
  pluginManager: {
    listPlugins: async () => ({ ok: true, value: pluginRows }),
    listBundles: async () => ({ ok: true, value: bundles }),
    setPluginEnabled: async (entryId, enabled) => {
      toggleCalls.push(['plugin', entryId, enabled]);
      return { ok: true, value: { stage: 'enable', target: entryId, enabled, changed: true, application: 'applied' } };
    },
    setBundleEnabled: async (name, enabled) => {
      toggleCalls.push(['bundle', name, enabled]);
      return { ok: true, value: { stage: 'enable', target: name, enabled, changed: true, application: 'applied' } };
    },
    installBundle: async (spec, options) => {
      toggleCalls.push(['install', spec, options]);
      return { ok: true, value: { stage: 'install', target: spec, enabled: true, changed: true, application: 'applied' } };
    },
  },
};
let usedRetain = 0;
ctx.sessions = {
  using: async (sessionId, options, operation) => {
    usedRetain++;
    assert.equal(typeof options.source, 'string');
    return operation({ binding: { session: { getSnapshot: () => ({ openState: 'open' }) } } });
  },
};

const injected = registration.options.inject('session-1');
assert.equal(typeof injected.load, 'function');
assert.equal(typeof injected.resolveText, 'function');
assert.equal(typeof injected.setPluginEnabled, 'function');
assert.equal(typeof injected.setBundleEnabled, 'function');
assert.equal(typeof injected.installBundle, 'function');
assert.equal(typeof injected.setMcpServerEnabled, 'function');

let snapshot = await injected.load({ presetId: 'standard' });
assert.equal(snapshot.presetName, 'Standard');
assert.equal(snapshot.presetIsDefault, true);
assert.deepEqual(snapshot.plugins.map((item) => item.title), ['命令行', 'tool-web', 'tool-goal']);
assert.equal(snapshot.plugins[0].description, '执行命令。');
assert.deepEqual(snapshot.plugins.map((item) => item.state), ['mounted', 'mounted', 'failed']);
assert.deepEqual(snapshot.skills.map((item) => item.title), ['office', 'hidden', 'broken']);
assert.equal(skillsCalls, 1);
assert.equal(usedRetain, 1);

// MCP rows: profile rows are togglable, preset-provided rows are read-only, and
// the same server is not listed twice.
assert.deepEqual(snapshot.mcp.map((item) => item.title), ['mcp-github', 'mcp-native', 'mcp-web', 'mcp-native-preset']);
assert.deepEqual(snapshot.mcp.map((item) => item.enabled), [true, true, false, true]);
assert.deepEqual(snapshot.mcp.map((item) => item.editable), [true, true, false, false]);
assert.equal(snapshot.mcp[2].reasonKey, 'readOnlyManagement');
assert.equal(snapshot.mcp[3].reasonKey, 'readOnlyPreset');

// Bundles: only installed bundles are listed, and only installed profile bundles toggle.
assert.deepEqual(snapshot.bundles.map((item) => item.name), ['dsh-plugin-whale-pet', '@xbzbing/dsh-git-panel', '@deepseek-ai/dsh-dingtalk']);
assert.deepEqual(snapshot.bundles.map((item) => item.enabled), [true, false, true]);
assert.deepEqual(snapshot.bundles.map((item) => item.editable), [true, true, true]);
assert.deepEqual(snapshot.bundles.map((item) => item.rowCount), [1, 1, 1]);

// Official connectors are connector bundles. Installed ones come from
// listBundles; missing ones come from the local official catalog because
// listBundles does not offer them. Both keep the Connectors tab order and
// never appear as MCP server rows.
assert.deepEqual(
  snapshot.connectors.map((item) => item.name),
  [
    '@deepseek-ai/dsh-feishu',
    '@deepseek-ai/dsh-wecom',
    '@deepseek-ai/dsh-dingtalk',
    '@deepseek-ai/dsh-tencent-meeting',
    '@deepseek-ai/dsh-notion',
    '@deepseek-ai/dsh-tencent-docs',
    '@deepseek-ai/dsh-linear',
  ],
);
assert.deepEqual(snapshot.connectors.map((item) => item.title), ['飞书', '企业微信', '钉钉', '腾讯会议', 'Notion', '腾讯文档', 'Linear']);
assert.deepEqual(snapshot.connectors.map((item) => item.installed), [false, false, true, false, false, false, false]);
assert.deepEqual(snapshot.connectors.map((item) => item.enabled), [false, false, true, false, false, false, false]);
assert.deepEqual(snapshot.connectors.map((item) => item.editable), [false, false, true, false, false, false, false]);
assert.deepEqual(snapshot.connectors.map((item) => item.installable), [true, true, false, true, true, true, true]);
assert.equal(snapshot.connectors[2].installSpec, undefined, 'an installed connector exposes no install target');
assert.equal(snapshot.connectors[0].installSpec, '@deepseek-ai/dsh-feishu@0.4.0-rc.2', 'the boot release builds a missing connector install spec');
assert.equal(snapshot.connectors[4].installSpec, '@deepseek-ai/dsh-notion@0.4.0-rc.2');
assert.equal(snapshot.connectors[2].icon, 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=');
assert.equal(snapshot.connectors[0].icon, undefined, 'a missing connector has no package metadata icon');
assert.ok(snapshot.mcp.every((item) => !String(item.key).startsWith('connector#')), 'connectors are not part of the MCP server rows');

// Without a boot release label and without a bundle install target, a missing
// connector stays visible but its Install action is withheld.
const savedBoot = sandbox.window.__DSH_BOOT__;
delete sandbox.window.__DSH_BOOT__;
snapshot = await injected.load({ presetId: 'standard' });
assert.equal(snapshot.connectors.length, 7);
assert.ok(snapshot.connectors.every((item) => item.installable === false), 'no release label means no install spec');
sandbox.window.__DSH_BOOT__ = savedBoot;
snapshot = await injected.load({ presetId: 'standard' });

// Toggle actions forward the exact ids the Host expects.
const applied = await injected.setPluginEnabled('include:mcp-web', true);
assert.equal(applied.application, 'applied');
assert.deepEqual(toggleCalls.at(-1), ['plugin', 'include:mcp-web', true]);
await injected.setBundleEnabled('dsh-plugin-whale-pet', false);
assert.deepEqual(toggleCalls.at(-1), ['bundle', 'dsh-plugin-whale-pet', false]);
const installedConnector = await injected.installBundle('@deepseek-ai/dsh-notion@0.4.0-rc.2');
assert.equal(installedConnector.application, 'applied');
assert.deepEqual(toggleCalls.at(-1), ['install', '@deepseek-ai/dsh-notion@0.4.0-rc.2', { enabled: true }]);

// In-band business failures become rejections carrying the error code.
ctx.remote.pluginManager.setPluginEnabled = async () => ({
  ok: true,
  value: { stage: 'enable', target: 'include:mcp-web', enabled: true, changed: false, application: 'failed', error: { code: 'management-required' } },
});
await assert.rejects(() => injected.setPluginEnabled('include:mcp-web', true), /management-required/);
ctx.remote.pluginManager.installBundle = async () => ({
  ok: true,
  value: { stage: 'install', target: 'x', changed: false, application: 'failed', error: { code: 'stop-profile' } },
});
await assert.rejects(() => injected.installBundle('x'), /stop-profile/);

// A failing manager read degrades the panel instead of rejecting.
ctx.remote.pluginManager = {
  listPlugins: async () => { throw new Error('manager offline'); },
  listBundles: async () => ({ ok: true, value: [] }),
  setPluginEnabled: async () => ({ ok: true, value: { application: 'applied' } }),
  setBundleEnabled: async () => ({ ok: true, value: { application: 'applied' } }),
};
snapshot = await injected.load({ presetId: 'standard' });
assert.equal(snapshot.mcp.length, 2, 'preset MCP rows still listed when the manager read fails');
assert.deepEqual(snapshot.mcp.map((item) => item.title), ['mcp-native-preset', 'mcp-github']);
assert.equal(snapshot.errors.manager, 'manager offline');
assert.deepEqual(snapshot.plugins.map((item) => item.title), ['命令行', 'tool-web', 'tool-goal']);

// unknown preset falls back to the default preset
snapshot = await injected.load({ presetId: 'nope' });
assert.equal(snapshot.presetName, 'Standard');

// a failing skills transport degrades to an empty list, never throws
ctx.remote.skills = { list: async () => { throw new Error('offline'); } };
snapshot = await injected.load({});
assert.deepEqual(snapshot.skills, []);

// a closed session skips the skill read
ctx.sessions.using = async (sessionId, options, operation) => operation({ binding: { session: { getSnapshot: () => ({ openState: 'closed' }) } } });
snapshot = await injected.load({});
assert.deepEqual(snapshot.skills, []);

// ---- Render branches ------------------------------------------------------
// Restore a healthy fake surface for the render assertions; the degradation
// probes above intentionally broke it.
ctx.remote = {
  pluginInventory: { list: async () => ({ ok: true, value: inventory }) },
  skills: { list: async () => ({ ok: true, value: { skills: [{ name: 'office', description: 'Office work.', modelInvocable: true, path: 'skills/office' }] } }) },
  pluginManager: {
    listPlugins: async () => ({ ok: true, value: pluginRows }),
    listBundles: async () => ({ ok: true, value: bundles }),
    setPluginEnabled: async (entryId, enabled) => ({ ok: true, value: { stage: 'enable', target: entryId, enabled, changed: true, application: 'applied' } }),
    setBundleEnabled: async (name, enabled) => {
      toggleCalls.push(['bundle', name, enabled]);
      return { ok: true, value: { stage: 'enable', target: name, enabled, changed: true, application: 'applied' } };
    },
    installBundle: async (spec, options) => {
      toggleCalls.push(['install', spec, options]);
      return { ok: true, value: { stage: 'install', target: spec, enabled: true, changed: true, application: 'applied' } };
    },
  },
};
ctx.sessions = {
  using: async (sessionId, options, operation) => operation({ binding: { session: { getSnapshot: () => ({ openState: 'open' }) } } }),
};

const baseProps = {
  sessionId: 'session-1',
  resolveText: injected.resolveText,
  load: async () => snapshot,
  setPluginEnabled: injected.setPluginEnabled,
  setBundleEnabled: injected.setBundleEnabled,
  installBundle: injected.installBundle,
  t: (key, params) => (params === undefined ? `[${key}]` : `[${key}:${JSON.stringify(params)}]`),
};

function render(props, openState, readySnapshot, tab) {
  React.reset();
  React.slots.length = 0;
  React.slots[0] = openState === true;
  if (tab !== undefined) React.slots[1] = tab;
  if (readySnapshot !== undefined) React.slots[3] = { status: 'ready', snapshot: readySnapshot };
  return registration.Component(props);
}

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return; }
  if (typeof node !== 'object') return;
  if (typeof node.type === 'function') { walk(node.type({ ...node.props, children: node.children }), visit); return; }
  visit(node);
  (node.children ?? []).forEach((child) => walk(child, visit));
}

// collapsed (default state)
let tree = render({ ...baseProps, useProjection: () => ({ getSnapshot: () => 'standard' }) });
assert.ok(tree.props.className === 'spv-root');
let seen = [];
walk(tree, (node) => seen.push(node));
assert.ok(seen.some((node) => node.props?.className === 'spv-trigger'), 'header trigger renders');
assert.ok(seen.some((node) => node.props?.['aria-expanded'] === false), 'trigger starts collapsed');
assert.ok(!seen.some((node) => node.props?.className === 'spv-panel'), 'panel stays closed');

// expanded with data
const readySnapshot = await injected.load({ presetId: 'standard' });
tree = render({ ...baseProps, useProjection: () => ({ getSnapshot: () => 'standard' }) }, true, readySnapshot, 'mcp');
seen = [];
walk(tree, (node) => seen.push(node));
const classNames = seen.map((node) => node.props?.className).filter(Boolean);
assert.ok(classNames.includes('spv-panel'), 'expanded panel renders');
assert.ok(classNames.includes('spv-tabs'), 'tab row renders');
assert.equal(seen.filter((node) => node.props?.role === 'tab').length, 3, 'three tabs render');
const starLink = seen.find((node) => node.props?.['data-spv-star'] === 'github');
assert.ok(starLink, 'GitHub star link renders after the tabs');
assert.ok(
  seen.indexOf(starLink) > seen.indexOf(seen.filter((node) => node.props?.role === 'tab').at(-1)),
  'GitHub star link follows the last tab',
);
assert.equal(starLink.props.href, 'https://github.com/gcggcg/dsh-plugin-session-view', 'star link targets the public repository');
assert.equal(starLink.props.target, '_blank', 'star link opens the repository in a new tab');
assert.ok(String(starLink.props.rel).includes('noopener'), 'star link sets rel=noopener');
assert.ok(seen.some((node) => node.props?.role === 'switch'), 'MCP switch renders');
let mcpSwitches = seen.filter((node) => node.props?.role === 'switch');
assert.equal(mcpSwitches.length, 5, 'one switch per custom MCP row and installed official connector');
assert.equal(seen.filter((node) => node.props?.className === 'spv-connectorIcon').length, 1, 'an installed connector renders its package metadata icon');
for (const title of ['飞书', '企业微信', '钉钉', '腾讯会议', 'Notion', '腾讯文档', 'Linear']) {
  assert.ok(seen.some((node) => Array.isArray(node.children) && node.children.includes(title)), `official connector ${title} renders`);
}
const installButtons = seen.filter((node) => node.type === 'button' && node.props?.className === 'spv-button');
assert.equal(installButtons.length, 6, 'one install button per missing official connector');
assert.equal(installButtons.filter((node) => node.props.disabled).length, 0, 'every missing connector is installable while the boot release is known');
const notionInstall = installButtons.find((node) => node.props['data-connector'] === '@deepseek-ai/dsh-notion');
assert.ok(notionInstall && notionInstall.children.includes('[install]'), 'the missing Notion row shows Install');

const installCallsBefore = toggleCalls.filter((entry) => entry[0] === 'install').length;
notionInstall.props.onClick();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(toggleCalls.filter((entry) => entry[0] === 'install').length, installCallsBefore + 1, 'Install calls installBundle');
assert.deepEqual(toggleCalls.at(-1), ['install', '@deepseek-ai/dsh-notion@0.4.0-rc.2', { enabled: true }]);

const dingtalkSwitch = seen.find((node) => node.props?.role === 'switch' && String(node.props['aria-label']).includes('钉钉'));
assert.ok(dingtalkSwitch, 'the installed official connector has its switch');
dingtalkSwitch.props.onClick();
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(toggleCalls.at(-1), ['bundle', '@deepseek-ai/dsh-dingtalk', false], 'official connector switch toggles its bundle');

// plugins tab shows installed bundles and session plugins
tree = render({ ...baseProps }, true, readySnapshot, 'plugins');
seen = [];
walk(tree, (node) => seen.push(node));
let pluginSwitches = seen.filter((node) => node.props?.role === 'switch');
assert.equal(pluginSwitches.length, 3, 'one switch per installed bundle');
assert.ok(seen.some((node) => typeof node.props?.className === 'string' && node.props.className.includes('spv-tag')), 'session plugin state tag renders');

// skills tab renders skill rows without switches
tree = render({ ...baseProps }, true, readySnapshot, 'skills');
seen = [];
walk(tree, (node) => seen.push(node));
assert.equal(seen.filter((node) => node.props?.role === 'switch').length, 0, 'skills tab has no switches');
assert.ok(seen.some((node) => node.props?.title === 'skills/office'), 'skill row renders its path as the title');

// loading and error branches
for (const status of ['loading', 'error']) {
  React.reset();
  React.slots.length = 0;
  React.slots[0] = true;
  React.slots[3] = status === 'error' ? { status, message: 'boom' } : { status };
  seen = [];
  walk(registration.Component(baseProps), (node) => seen.push(node));
  assert.ok(seen.some((node) => node.props?.className === 'spv-panel'), `${status}: panel renders`);
}

// a missing standard prop set never throws
tree = render({ t: undefined, useProjection: undefined });
assert.ok(tree);

// ---- DSH native managed MCP servers ---------------------------------------
// `connectors.watchServers` is a stream. The panel consumes one snapshot,
// acknowledges and disposes that subscription, and toggles by revision through
// the official service rather than writing the old Loader row API.
const nativeRows = [
  { id: 'mcp-gitnexus', name: 'gitnexus', state: 'on', raw: { transport: 'stdio' }, inherited: false },
  { id: 'mcp-obsidian', name: 'obsidian', state: 'off', raw: { transport: 'streamable-http' }, inherited: false },
  { id: 'mcp-broken', name: 'broken', state: 'failed', error: 'handshake failed', raw: { transport: 'stdio' }, inherited: false },
  { id: 'mcp-opaque', name: 'opaque', state: 'on', inherited: false },
];
const nativeStreams = [];
const nativeSignals = [];
const connectorCalls = [];
const bundleReadArgs = [];
let nativeValue = { available: true, revision: 'revision-1', servers: nativeRows };
function managedStream(signal) {
  nativeSignals.push(signal);
  assert.ok(signal instanceof AbortSignal, 'watch receives an abort signal');
  const state = { accepted: 0, disposed: false };
  const stream = {
    [Symbol.asyncIterator]() { return this; },
    next: async () => ({ done: false, value: { value: nativeValue, accept: () => { state.accepted++; } } }),
    dispose: async () => { state.disposed = true; },
  };
  nativeStreams.push({ state });
  return stream;
}
ctx.remote = {
  pluginInventory: { list: async () => ({ ok: true, value: inventory }) },
  skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
  // ClientRemote.$stream reads this.connection; detaching it from ctx.remote
  // throws "Cannot read properties of undefined (reading 'connection')".
  // Keep the receiver dependency in the fake so the smoke test exercises the
  // same calling convention as the real Gateway client.
  connection: { interactions: 'answer' },
  $stream: function (options) {
    if (this.connection.interactions === 'none') throw new Error('$stream requires interactions=answer');
    return options.open(new AbortController().signal);
  },
  connectors: {
    watchServers: (signal) => managedStream(signal),
    setServerEnabled: async (...args) => {
      connectorCalls.push(args);
      return { ok: true };
    },
  },
  pluginManager: {
    listPlugins: async () => { throw new Error('legacy plugin rows must not be read when native management is available'); },
    listBundles: async (...args) => { bundleReadArgs.push(args); return { ok: true, value: bundles }; },
    setPluginEnabled: async () => { throw new Error('native MCP toggles must not call setPluginEnabled'); },
    setBundleEnabled: async (name, enabled) => {
      toggleCalls.push(['bundle', name, enabled]);
      return { ok: true, value: { application: 'applied' } };
    },
    installBundle: async (spec, options) => {
      toggleCalls.push(['install', spec, options]);
      return { ok: true, value: { stage: 'install', target: spec, enabled: true, changed: true, application: 'applied' } };
    },
  },
};
ctx.sessions = {
  using: async (sessionId, options, operation) => operation({ binding: { session: { getSnapshot: () => ({ openState: 'open' }) } } }),
};

const nativeSnapshot = await injected.load({ presetId: 'standard' });
assert.equal(nativeSnapshot.errors.manager, undefined);
assert.equal(nativeSnapshot.mcpRevision, 'revision-1');
assert.deepEqual(nativeSnapshot.mcp.map((item) => item.title), ['gitnexus', 'obsidian', 'broken', 'opaque', 'mcp-native-preset', 'mcp-github']);
assert.deepEqual(nativeSnapshot.mcp.map((item) => item.enabled), [true, false, true, true, true, true]);
assert.deepEqual(nativeSnapshot.mcp.slice(0, 4).map((item) => item.action), ['connector', 'connector', 'connector', 'connector']);
assert.deepEqual(nativeSnapshot.mcp.map((item) => item.editable), [true, true, true, false, false, false]);
assert.equal(nativeSnapshot.mcp[2].description, 'handshake failed');
assert.equal(nativeSnapshot.mcp[2].state, 'failed');
assert.equal(nativeSnapshot.mcp[3].reasonKey, 'readOnlyUnrecognized');
assert.equal(nativeStreams.length, 1, 'one native stream opened per snapshot');
assert.equal(nativeStreams[0].state.accepted, 1, 'stream item acknowledged');
assert.equal(nativeStreams[0].state.disposed, true, 'temporary stream disposed');
assert.equal(bundleReadArgs.length, 1);
assert.deepEqual(bundleReadArgs[0], [{}], 'listBundles receives its required options argument');
assert.equal(nativeSnapshot.bundles.length, 3, 'bundles still load in native mode');
assert.equal(nativeSnapshot.connectors.length, 7, 'official connectors still load in native mode');

await injected.setMcpServerEnabled('mcp-obsidian', true, 'revision-1');
assert.deepEqual(connectorCalls.at(-1), ['mcp-obsidian', true, 'revision-1']);
await injected.setMcpServerEnabled('mcp-gitnexus', false, 'revision-1');
assert.deepEqual(connectorCalls.at(-1), ['mcp-gitnexus', false, 'revision-1']);
const beforeBadCalls = connectorCalls.length;
await assert.rejects(() => injected.setMcpServerEnabled('mcp-obsidian', true), /revision is unavailable/);
assert.equal(connectorCalls.length, beforeBadCalls, 'a toggle without a revision is not dispatched');
ctx.remote.connectors.setServerEnabled = async (...args) => {
  connectorCalls.push(args);
  return { ok: false, error: { code: 'connectors/conflict', message: 'configuration changed' } };
};
await assert.rejects(
  () => injected.setMcpServerEnabled('mcp-obsidian', true, 'revision-1'),
  /connectors\/conflict: configuration changed/,
);

// The rendered switch must call the native setter with the row id, requested
// state, and snapshot revision.
ctx.remote.connectors.setServerEnabled = async (...args) => {
  connectorCalls.push(args);
  return { ok: true };
};
tree = render({ ...baseProps, setMcpServerEnabled: injected.setMcpServerEnabled }, true, nativeSnapshot, 'mcp');
seen = [];
walk(tree, (node) => seen.push(node));
const nativeSwitches = seen.filter((node) => node.props?.role === 'switch');
assert.equal(nativeSwitches.length, 7, 'one switch per native/preset MCP row and installed official connector');
assert.equal(nativeSwitches.filter((node) => node.props.disabled).length, 3, 'unreadable and preset rows are not switchable');
const obsidianSwitch = nativeSwitches.find((node) => String(node.props['aria-label']).includes('obsidian'));
assert.ok(obsidianSwitch, 'native server switch is labelled with its server name');
const beforeClickCalls = connectorCalls.length;
obsidianSwitch.props.onClick();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(connectorCalls.length, beforeClickCalls + 1);
assert.deepEqual(connectorCalls.at(-1), ['mcp-obsidian', true, 'revision-1']);
const opaqueSwitch = nativeSwitches.find((node) => String(node.props['aria-label']).includes('opaque'));
opaqueSwitch.props.onClick();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(connectorCalls.length, beforeClickCalls + 1, 'disabled native switch does not dispatch');

// An unavailable native service degrades the MCP section without hiding
// installed bundles, and its temporary subscription is still released.
nativeValue = { available: false };
const unavailableSnapshot = await injected.load({ presetId: 'standard' });
assert.match(unavailableSnapshot.errors.manager, /MCP server management is unavailable/);
assert.equal(unavailableSnapshot.bundles.length, 3);
assert.equal(unavailableSnapshot.connectors.length, 7);
assert.equal(nativeStreams.at(-1).state.accepted, 1);
assert.equal(nativeStreams.at(-1).state.disposed, true);

// dispose the registered effects
console.log('smoke ok:', {
  requires: [...required],
  dictionaries: dict.ns,
  registration: `${registration.options.name}#${registration.options.id}`,
  plugins: readySnapshot.plugins.length,
  mcp: readySnapshot.mcp.length,
  skills: readySnapshot.skills.length,
  bundles: readySnapshot.bundles.length,
});
