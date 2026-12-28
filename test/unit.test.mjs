import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { hashTree } from '../lib/checksum.js'
import { createInstallGuard } from '../lib/guard.js'
import { PinStore, parseTarget } from '../lib/store.js'

const SHA = 'a'.repeat(64)
const MD5 = 'b'.repeat(32)

async function withTemp(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'integrity-guard-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function fakeStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async get(name, version) {
      return map.get(`${name}@${version}`)
    },
    async put(entry) {
      map.set(`${entry.name}@${entry.version}`, entry)
      return entry
    },
  }
}

function harness({ mode = 'tofu', store = fakeStore(), digest = { sha256: SHA, md5: MD5, files: 2, bytes: 10 }, digestError, enabledApplication = 'applied' } = {}) {
  const calls = []
  const install = async (spec, options) => {
    calls.push({ kind: 'install', spec, options })
    return { changed: true, application: 'applied', stage: 'install', target: 'demo@1.0.0', bundle: 'demo', version: '1.0.0', packageResult: { exitCode: 0 } }
  }
  const setBundleEnabled = async (name, enabled) => {
    calls.push({ kind: 'enable', name, enabled })
    return { changed: true, application: enabledApplication, stage: 'enable', target: name, enabled }
  }
  const removeBundle = async (name) => {
    calls.push({ kind: 'remove', name })
    return { changed: true, application: 'applied', stage: 'remove', target: name }
  }
  const guard = createInstallGuard({
    mode,
    store,
    install,
    setBundleEnabled,
    removeBundle,
    digestInstalled: async () => {
      if (digestError !== undefined) throw digestError
      return digest
    },
    logger: { info() {}, warn() {} },
  })
  return { guard, calls, store }
}

test('hashTree is deterministic and excludes node_modules', async () => {
  await withTemp(async (dir) => {
    await mkdir(path.join(dir, 'sub'))
    await mkdir(path.join(dir, 'node_modules', 'dep'), { recursive: true })
    await writeFile(path.join(dir, 'a.txt'), 'hello')
    await writeFile(path.join(dir, 'sub', 'b.txt'), 'world')
    await writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'ignored')
    await symlink('a.txt', path.join(dir, 'link'))
    const first = await hashTree(dir)
    const second = await hashTree(dir)
    assert.deepEqual(first, second)
    assert.match(first.sha256, /^[0-9a-f]{64}$/)
    assert.match(first.md5, /^[0-9a-f]{32}$/)
    assert.equal(first.files, 2)
    await writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'changed but still ignored')
    assert.deepEqual(await hashTree(dir), first)
    await writeFile(path.join(dir, 'a.txt'), 'tampered')
    const changed = await hashTree(dir)
    assert.notEqual(changed.sha256, first.sha256)
    assert.notEqual(changed.md5, first.md5)
  })
})

test('PinStore persists, normalizes and deletes pins', async () => {
  await withTemp(async (dir) => {
    const store = new PinStore(path.join(dir, 'checks.json'))
    assert.deepEqual(await store.read(), { version: 1, entries: {} })
    await store.put({ name: '@scope/demo', version: '1.2.3', sha256: SHA.toUpperCase(), md5: MD5 })
    const pin = await store.get('@scope/demo', '1.2.3')
    assert.equal(pin.sha256, SHA)
    assert.equal(pin.md5, MD5)
    assert.equal(pin.source, undefined)
    assert.equal(await store.delete('@scope/demo', '1.2.3'), true)
    assert.equal(await store.get('@scope/demo', '1.2.3'), undefined)
    assert.equal(await store.delete('@scope/demo', '1.2.3'), false)
  })
})

test('parseTarget handles scoped names', () => {
  assert.deepEqual(parseTarget('demo@1.0.0'), { name: 'demo', version: '1.0.0' })
  assert.deepEqual(parseTarget('@scope/demo@1.0.0'), { name: '@scope/demo', version: '1.0.0' })
  assert.throws(() => parseTarget('demo'))
})

test('tofu records a first install and enables after verification', async () => {
  const { guard, calls, store } = harness()
  const result = await guard('demo@1.0.0')
  assert.equal(calls[0].kind, 'install')
  assert.equal(calls[0].options.enabled, false)
  assert.equal(calls[1].kind, 'enable')
  assert.equal(calls[1].enabled, true)
  assert.equal(store.map.size, 1)
  assert.equal(result.application, 'applied')
  assert.equal(result.bundle, 'demo')
  assert.deepEqual(result.packageResult, { exitCode: 0 })
})

test('tofu blocks a later mismatch and removes the package', async () => {
  const store = fakeStore({ 'demo@1.0.0': { name: 'demo', version: '1.0.0', sha256: 'c'.repeat(64) } })
  const { guard, calls } = harness({ store })
  await assert.rejects(() => guard('demo@1.0.0'), /checksum mismatch/)
  assert.equal(calls[0].options.enabled, false)
  assert.equal(calls[1].kind, 'remove')
  assert.equal(calls.filter(call => call.kind === 'enable').length, 0)
})

test('strict blocks an unpinned package with actionable hashes', async () => {
  const { guard, calls, store } = harness({ mode: 'strict' })
  await assert.rejects(
    () => guard('demo@1.0.0'),
    error => error.code === 'PLUGIN_INTEGRITY_FAILED' && error.message.includes(SHA) && error.message.includes(MD5),
  )
  assert.equal(calls[0].options.enabled, false)
  assert.equal(calls[1].kind, 'remove')
  assert.equal(calls.filter(call => call.kind === 'enable').length, 0)
  assert.equal(store.map.size, 0)
})

test('strict accepts an explicit matching pin', async () => {
  const store = fakeStore({ 'demo@1.0.0': { name: 'demo', version: '1.0.0', sha256: SHA, md5: MD5 } })
  const { guard, calls } = harness({ mode: 'strict', store })
  const result = await guard('demo@1.0.0')
  assert.equal(calls.filter(call => call.kind === 'enable').length, 1)
  assert.equal(result.application, 'applied')
})

test('monitor allows a mismatch but still installs disabled first', async () => {
  const store = fakeStore({ 'demo@1.0.0': { name: 'demo', version: '1.0.0', sha256: 'c'.repeat(64) } })
  const { guard, calls } = harness({ mode: 'monitor', store })
  await guard('demo@1.0.0')
  assert.equal(calls[0].options.enabled, false)
  assert.equal(calls.filter(call => call.kind === 'remove').length, 0)
  assert.equal(calls.filter(call => call.kind === 'enable').length, 1)
})

test('enabled false keeps the verified package disabled', async () => {
  const { guard, calls } = harness()
  const result = await guard('demo@1.0.0', { enabled: false })
  assert.equal(calls.filter(call => call.kind === 'enable').length, 0)
  assert.equal(result.enabled, undefined)
})

test('a digest failure fails closed outside monitor mode', async () => {
  const { guard, calls } = harness({ digestError: new Error('boom') })
  await assert.rejects(() => guard('demo@1.0.0'), /cannot hash demo@1.0.0/)
  assert.equal(calls[1].kind, 'remove')
})

test('a failed activation is returned after installation was verified', async () => {
  const { guard, calls } = harness({ enabledApplication: 'failed' })
  const result = await guard('demo@1.0.0')
  assert.equal(result.application, 'failed')
  assert.equal(calls.filter(call => call.kind === 'enable').length, 1)
  assert.equal(calls.filter(call => call.kind === 'remove').length, 0)
})
