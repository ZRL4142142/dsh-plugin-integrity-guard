/** Persistent checksum pins for installed plugin bundles. */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDigest } from './checksum.js'

export const MANIFEST_VERSION = 1

/** Canonical identity of one plugin version. */
export function pinKey(name, version) {
  return `${name}@${version}`
}

/**
 * Split `name@version` at the last at-sign so scoped package names work.
 * @param {string} target
 * @returns {{ name: string, version: string }}
 */
export function parseTarget(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('target must be a package name or name@version')
  const separator = target.lastIndexOf('@')
  if (separator <= 0) throw new Error(`target must be name@version: ${target}`)
  const name = target.slice(0, separator)
  const version = target.slice(separator + 1)
  if (name.length === 0 || version.length === 0) throw new Error(`target must be name@version: ${target}`)
  return { name, version }
}

/** Normalize one pin before it is stored or compared. */
export function normalizePin(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('pin entry must be an object')
  const name = entry.name
  const version = entry.version
  if (typeof name !== 'string' || name.length === 0) throw new Error('pin entry needs a package name')
  if (typeof version !== 'string' || version.length === 0) throw new Error('pin entry needs a version')
  const pin = {
    name,
    version,
    ...(entry.sha256 === undefined ? {} : { sha256: String(entry.sha256).toLowerCase() }),
    ...(entry.md5 === undefined ? {} : { md5: String(entry.md5).toLowerCase() }),
  }
  if (pin.sha256 === undefined && pin.md5 === undefined) throw new Error('pin entry needs sha256, md5, or both')
  if (pin.sha256 !== undefined && !isDigest(pin.sha256, 'sha256')) throw new Error('sha256 must be 64 hexadecimal characters')
  if (pin.md5 !== undefined && !isDigest(pin.md5, 'md5')) throw new Error('md5 must be 32 hexadecimal characters')
  for (const field of ['files', 'bytes']) {
    if (entry[field] !== undefined) {
      if (!Number.isSafeInteger(entry[field]) || entry[field] < 0) throw new Error(`${field} must be a non-negative integer`)
      pin[field] = entry[field]
    }
  }
  for (const field of ['recordedAt', 'source']) {
    if (entry[field] !== undefined) pin[field] = String(entry[field])
  }
  return pin
}

/** File-backed pin manifest with ordered writes. */
export class PinStore {
  #file
  #chain = Promise.resolve()

  constructor(file) {
    this.#file = file
  }

  get file() {
    return this.#file
  }

  /** Read the manifest; a missing file is an empty manifest. */
  async read() {
    let text
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: MANIFEST_VERSION, entries: {} }
      throw error
    }
    let data
    try {
      data = JSON.parse(text)
    } catch (error) {
      throw new Error(`${this.#file} is not valid JSON: ${error.message}`)
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${this.#file} must contain a JSON object`)
    if (data.version !== undefined && data.version !== MANIFEST_VERSION) throw new Error(`${this.#file} has unsupported version ${String(data.version)}`)
    if (data.entries !== undefined && (data.entries === null || typeof data.entries !== 'object' || Array.isArray(data.entries))) {
      throw new Error(`${this.#file}: entries must be an object`)
    }
    return { version: MANIFEST_VERSION, entries: data.entries ?? {} }
  }

  async list() {
    return (await this.read()).entries
  }

  async get(name, version) {
    const entries = await this.list()
    return entries[pinKey(name, version)]
  }

  async put(entry) {
    const pin = normalizePin({ ...entry, recordedAt: entry.recordedAt ?? new Date().toISOString() })
    await this.#mutate(entries => {
      entries[pinKey(pin.name, pin.version)] = pin
      return pin
    })
    return pin
  }

  async delete(name, version) {
    let deleted = false
    await this.#mutate(entries => {
      deleted = Object.hasOwn(entries, pinKey(name, version))
      delete entries[pinKey(name, version)]
      return deleted
    })
    return deleted
  }

  async #mutate(change) {
    const run = this.#chain.then(async () => {
      const manifest = await this.read()
      const result = change(manifest.entries)
      await this.#write(manifest.entries)
      return result
    })
    this.#chain = run.catch(() => {})
    return run
  }

  async #write(entries) {
    await mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temporary, `${JSON.stringify({ version: MANIFEST_VERSION, updatedAt: new Date().toISOString(), entries }, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, this.#file)
  }
}
