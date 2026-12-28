const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const panel = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

function element(tag = 'div') {
  return {
    tagName: tag.toUpperCase(), textContent: '', value: '', disabled: false,
    children: [], attributes: {}, className: '', classList: { toggle() {}, add() {} },
    get childElementCount() { return this.children.length },
    get firstChild() { return this.children[0] },
    setAttribute(name, value) { this.attributes[name] = String(value) },
    getAttribute(name) { return this.attributes[name] ?? null },
    addEventListener(name, handler) { this[name] = handler },
    appendChild(child) { this.children.push(child); return child },
    append(...children) { this.children.push(...children) },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1) },
    querySelectorAll() { return this.children },
  }
}

function renderFixture() {
  const nodes = {}
  const document = {
    documentElement: { lang: 'zh-CN' }, createElement: element,
    getElementById: id => nodes[id] ??= element(),
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
  }
  const context = vm.createContext({ document, window: {} })
  vm.runInContext(panel.slice(0, panel.lastIndexOf('boot();')), context)
  context.state = { autoCheckin: { enabled: false, hours: [9], perAccountDevice: true } }
  context.render = context.paintAutoNote = context.paintKeepAliveNote = () => {}
  context.bind()
  return { context, button: context.$('traeCheckinMode') }
}

test('an older panel only submits the edited setting and keeps unsaved hours', async () => {
  const { context, button } = renderFixture()
  const patches = []
  const confirmations = []
  context.runBusy = (_, work) => work()
  context.invoke = async (name, patch) => patches.push([name, structuredClone(patch)])
  context.confirmGrowth = async message => { confirmations.push(message); return false }
  context.state.autoCheckin.enabled = true
  context.renderAutoCheckin()
  const hours = context.$('autoHours')
  hours.value = '11,21'
  hours.input()
  button.click()
  await tick()
  assert.deepEqual(patches.pop(), ['xd.setAutoCheckin', { perAccountDevice: false }])
  context.renderAutoCheckin()
  assert.equal(hours.value, '11,21')
  context.$('autoHoursSave').click()
  await tick()
  assert.deepEqual(patches.pop(), ['xd.setAutoCheckin', { hours: [11, 21] }])
  context.state.autoCheckin.hours = [12]
  context.renderAutoCheckin()
  assert.equal(hours.value, '12')

  const [on, off] = context.$('autoControl').children
  await on.click()
  assert.deepEqual(patches, [])
  hours.value = '25'
  hours.input()
  await off.click()
  await tick()
  assert.deepEqual(patches.pop(), ['xd.setAutoCheckin', { enabled: false }])
  context.state.autoCheckin.enabled = false
  context.renderAutoCheckin()
  assert.equal(hours.value, '25')
  await on.click()
  assert.deepEqual(confirmations, [context.t('auto.enableConfirm')])
  assert.deepEqual(patches, [])
  context.confirmGrowth = async () => true
  await on.click()
  assert.deepEqual(patches, [['xd.setAutoCheckin', { enabled: true }]])
})

test('run now asks about spending even when WorkBuddy looks disabled', async () => {
  const { context } = renderFixture()
  const calls = []
  context.state.sources = { workbuddy: false, trae: true }
  context.runBusy = (_, work) => work()
  context.invoke = async name => calls.push(name)
  context.confirmGrowth = async message => { calls.push(message); return false }
  const run = context.$('autoRunNow')
  await run.click()
  assert.deepEqual(calls, [context.t('auto.runConfirm')])
  context.confirmGrowth = async () => true
  await run.click()
  assert.deepEqual(calls, [context.t('auto.runConfirm'), 'xd.runCheckinNow'])
})

test('only an explicit zero clears the credit reserve', () => {
  const { context } = renderFixture()
  const saved = []
  context.setCreditReserve = (_, value) => saved.push(value)
  const account = { id: 'A', creditReserve: 50 }
  const controls = context.reserveRow(account).children
  const input = controls.find(control => control.tagName === 'INPUT')
  const save = controls.find(control => control.type === 'button')
  for (const value of ['50', '-1', '0.9', '40.5', '1e-999', '']) {
    input.value = value
    input.input()
    input.keydown({ key: 'Enter' })
    assert.equal(save.disabled, true, value)
  }
  assert.deepEqual(saved, [])
  assert.equal(context.reserveRow(account).children.find(control => control.type === 'button').disabled, true)
  input.value = '40'
  input.input()
  input.keydown({ key: 'Enter' })
  input.value = '0'
  input.input()
  assert.equal(save.disabled, false)
  save.click()
  assert.deepEqual(saved, [40, 0])
})
