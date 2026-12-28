const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { root } = require('./ts-loader.cjs')

const entry = path.join(root, 'main.js')
const source = fs.readFileSync(entry, 'utf8')

function loadHost({ plugin = {}, modules = {}, ...globals } = {}) {
  const context = vm.createContext({
    require(name) {
      if (name.startsWith('node:')) return require(name)
      const key = name.slice('./lib/'.length)
      return modules[key] ?? require('../src/' + key + '.ts')
    },
    pi: { plugin }, module: { exports: {} }, __dirname: path.dirname(entry),
    AbortController, AbortSignal, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    fetch, structuredClone, ...globals,
  })
  const run = code => vm.runInContext(code, context)
  vm.runInContext(source, context, { filename: entry })
  return { context, run, invoke: context.onPanelInvoke }
}

module.exports = { loadHost }
