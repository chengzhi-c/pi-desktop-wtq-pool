'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.join(__dirname, '..')

function loadEntry(t, settings) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'wtq-provider-names-'))
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }))
  const dataPath = path.join(temporary, 'data')
  fs.mkdirSync(dataPath, { recursive: true })
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
  if (manifest.contributes) manifest.contributes.providers = []
  fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

  const ownRequire = createRequire(path.join(root, 'main.js'))
  const login = {
    startDeviceLogin: async () => ({ state: 'fixture-login', authUrl: 'https://copilot.tencent.com/login' }),
    pollDeviceLogin: async () => ({ status: 'pending' }),
  }
  const context = vm.createContext({
    require: (name) => (name === './lib/login' ? login : ownRequire(name)),
    module: { exports: {} },
    __dirname: temporary,
    console: { log() {}, warn() {}, error() {} },
    AbortController, AbortSignal, fetch,
    setTimeout, clearTimeout, setInterval, clearInterval,
    process,
    pi: {
      plugin: {
        getSettings: async () => JSON.parse(JSON.stringify(settings)),
        setSettings: async (patch) => { Object.assign(settings, JSON.parse(JSON.stringify(patch))) },
        getDataPath: async () => dataPath,
        getManifest: async () => JSON.parse(fs.readFileSync(path.join(temporary, 'manifest.json'), 'utf8')),
      },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      events: { on: () => {}, off: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
      shell: { openExternal: async () => {} },
    },
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context)
  return { plugin: context.module.exports, temporary, context, settings }
}

const clone = (value) => JSON.parse(JSON.stringify(value))

test('custom provider names override manifest declarations while keeping provider ids intact', async (t) => {
  const settings = {
    enabled: true,
    sourceWorkbuddy: false,
    sourceTrae: false,
    sourceQoder: false,
    distribution: 'priority',
    cooldownSeconds: 60,
    authFile: '',
    showComposerPoints: false,
  }
  const host = loadEntry(t, settings)
  await host.plugin.onLoad()
  try {
    const initial = await host.plugin.onPanelInvoke('xd.state', {})
    assert.deepEqual(clone(initial.providerNames), {})
    assert.equal(initial.defaultProviderNames.cn, 'WTQ Pool (CN)')
    assert.equal(initial.defaultProviderNames['trae:cn'], 'WTQ Pool Trae (CN)')
    assert.equal(initial.defaultProviderNames['qoder:global'], 'WTQ Pool Qoder (Global)')

    // Rename WorkBuddy CN and Trae CN.
    const afterWb = await host.plugin.onPanelInvoke('xd.setProviderName', {
      gateway: 'cn',
      name: '  我的国内通道  ',
    })
    assert.deepEqual(clone(afterWb.providerNames), { cn: '我的国内通道' })
    assert.deepEqual(clone(settings.providerNames), { cn: '我的国内通道' })

    const afterTrae = await host.plugin.onPanelInvoke('xd.setProviderName', {
      gateway: 'trae:cn',
      name: 'Trae 备用池',
    })
    assert.deepEqual(clone(afterTrae.providerNames), { cn: '我的国内通道', 'trae:cn': 'Trae 备用池' })

    const wbDesc = vm.runInContext('descriptorFor("cn")', host.context)
    assert.equal(wbDesc.id, 'wtqpool-cn', 'provider id must remain unchanged')
    assert.equal(wbDesc.name, '我的国内通道')

    const wbGlobalDesc = vm.runInContext('descriptorFor("global")', host.context)
    assert.equal(wbGlobalDesc.id, 'wtqpool-global')
    assert.equal(wbGlobalDesc.name, 'WTQ Pool (Global)')

    const traeDesc = vm.runInContext('descriptorForTrae("cn")', host.context)
    assert.equal(traeDesc.id, 'wtqpool-trae-cn')
    assert.equal(traeDesc.name, 'Trae 备用池')

    // Warming descriptors must also pick up the updated display name.
    const warmed = vm.runInContext(
      'warmingDescriptor({ id: "wtqpool-trae-cn", name: "WTQ Pool Trae (CN)", baseUrl: "http://127.0.0.1:41851/v1", models: [] })',
      host.context,
    )
    assert.equal(warmed.name, 'Trae 备用池')
    assert.equal(warmed.id, 'wtqpool-trae-cn')

    // Writing a declaration persists the custom name into manifest.json.
    const written = vm.runInContext('writeDeclaration([descriptorFor("cn"), descriptorForTrae("cn")])', host.context)
    assert.equal(written.ok, true)
    const manifest = JSON.parse(fs.readFileSync(path.join(host.temporary, 'manifest.json'), 'utf8'))
    assert.deepEqual(
      manifest.contributes.providers.map((p) => ({ id: p.id, name: p.name })),
      [
        { id: 'wtqpool-cn', name: '我的国内通道' },
        { id: 'wtqpool-trae-cn', name: 'Trae 备用池' },
      ],
    )

    // Blank string clears the override and restores the built-in default name.
    const afterReset = await host.plugin.onPanelInvoke('xd.setProviderName', {
      gateway: 'cn',
      name: '   ',
    })
    assert.deepEqual(clone(afterReset.providerNames), { 'trae:cn': 'Trae 备用池' })
    assert.equal(vm.runInContext('descriptorFor("cn").name', host.context), 'WTQ Pool (CN)')
  } finally {
    await host.plugin.onUnload()
  }
})

test('xd.setProviderName rejects invalid gateway keys and invalid names without mutating settings', async (t) => {
  const settings = {
    enabled: true,
    sourceWorkbuddy: false,
    sourceTrae: false,
    sourceQoder: false,
    distribution: 'priority',
    cooldownSeconds: 60,
    authFile: '',
    showComposerPoints: false,
    providerNames: { cn: 'Kept Name' },
  }
  const host = loadEntry(t, settings)
  await host.plugin.onLoad()
  try {
    await assert.rejects(
      () => host.plugin.onPanelInvoke('xd.setProviderName', { gateway: 'unknown', name: 'Test' }),
      /unknown gateway/,
    )
    await assert.rejects(
      () => host.plugin.onPanelInvoke('xd.setProviderName', { gateway: 'cn', name: 123 }),
      /invalid provider name/,
    )
    await assert.rejects(
      () => host.plugin.onPanelInvoke('xd.setProviderName', { gateway: 'cn', name: 'a'.repeat(81) }),
      /invalid provider name/,
    )
    await assert.rejects(
      () => host.plugin.onPanelInvoke('xd.setProviderName', { gateway: 'cn', name: 'line1\nline2' }),
      /invalid provider name/,
    )
    assert.deepEqual(settings.providerNames, { cn: 'Kept Name' })
  } finally {
    await host.plugin.onUnload()
  }
})
