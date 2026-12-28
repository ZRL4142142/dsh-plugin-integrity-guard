/** Install-time checksum policy used by the Host entry point and its tests. */
import { isDigest } from './checksum.js'

/** Compare the checksums a pin names against the installed package's actual digest. */
export function comparePin(pin, actual) {
  if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) return { ok: false, reason: 'invalid-pin' }
  const checks = []
  for (const algorithm of ['sha256', 'md5']) {
    const expected = pin[algorithm]
    if (expected === undefined) continue
    if (!isDigest(expected, algorithm)) return { ok: false, reason: 'invalid-pin', algorithm }
    if (expected.toLowerCase() !== actual[algorithm]) {
      return { ok: false, reason: 'mismatch', algorithm, expected: expected.toLowerCase(), actual: actual[algorithm] }
    }
    checks.push(algorithm)
  }
  if (checks.length === 0) return { ok: false, reason: 'invalid-pin' }
  return { ok: true, algorithms: checks }
}

/** An applied installation result that actually added a bundle. */
function installedBundle(result) {
  if (result === null || typeof result !== 'object') return undefined
  if (result.application === 'failed' || result.application === 'cancelled') return undefined
  if (typeof result.bundle !== 'string' || typeof result.version !== 'string') return undefined
  return { name: result.bundle, version: result.version }
}

/** Keep installation details when the activation result replaces the state fields. */
function mergeEnabledResult(installResult, enabledResult) {
  return {
    ...installResult,
    ...enabledResult,
    target: installResult.target ?? enabledResult.target,
    bundle: installResult.bundle,
    version: installResult.version,
    ...(installResult.packageResult === undefined ? {} : { packageResult: installResult.packageResult }),
    ...(installResult.registries === undefined ? {} : { registries: installResult.registries }),
    ...(installResult.approvedBuilds === undefined ? {} : { approvedBuilds: installResult.approvedBuilds }),
  }
}

/**
 * Wrap one installation. The package is first installed without activation so
 * an unverified bundle never loads, then checked, then enabled when requested.
 * @param {{
 *   install: (spec: string, options: object) => Promise<any>,
 *   setBundleEnabled: (name: string, enabled: boolean) => Promise<any>,
 *   removeBundle: (name: string) => Promise<any>,
 *   digestInstalled: (name: string, version: string) => Promise<{ sha256: string, md5: string, files: number, bytes: number }>,
 *   store: { get: Function, put: Function },
 *   mode: 'tofu' | 'strict' | 'monitor',
 *   logger?: { info?: Function, warn?: Function },
 * }} dependencies
 */
export function createInstallGuard(dependencies) {
  const { install, setBundleEnabled, removeBundle, digestInstalled, store, mode, logger } = dependencies

  async function rollback(name, originalError) {
    try {
      const result = await removeBundle(name)
      if (result?.application === 'failed' || result?.application === 'cancelled') {
        logger?.warn?.(`integrity-guard: failed to remove unverified bundle ${name}: ${result.error?.diagnostic ?? result.application}`)
      }
    } catch (error) {
      logger?.warn?.(`integrity-guard: failed to remove unverified bundle ${name}: ${error?.message ?? String(error)}`)
    }
    throw originalError
  }

  function failure(message, pin, actual) {
    const error = new Error(message)
    error.name = 'PluginIntegrityError'
    error.code = 'PLUGIN_INTEGRITY_FAILED'
    if (pin !== undefined) error.pin = pin
    if (actual !== undefined) error.actual = actual
    return error
  }

  return async function guardedInstall(spec, options) {
    const request = options === null || typeof options !== 'object' ? {} : options
    const wantEnabled = request.enabled !== false
    const installResult = await install(spec, { ...request, enabled: false })
    const installed = installedBundle(installResult)
    if (installed === undefined) return installResult
    const { name, version } = installed
    const key = `${name}@${version}`
    let actual
    try {
      actual = await digestInstalled(name, version)
    } catch (error) {
      const message = `integrity-guard: cannot hash ${key}: ${error?.message ?? String(error)}`
      if (mode === 'monitor') {
        logger?.warn?.(message)
        return finish(installResult, wantEnabled, name)
      }
      return rollback(name, failure(
        `${message}. The unverified package was removed and was not loaded.`,
      ))
    }
    let pin
    try {
      pin = await store.get(name, version)
    } catch (error) {
      const message = `integrity-guard: cannot read the checksum manifest for ${key}: ${error?.message ?? String(error)}`
      if (mode === 'monitor') {
        logger?.warn?.(message)
        return finish(installResult, wantEnabled, name)
      }
      return rollback(name, failure(`${message}. The unverified package was removed and was not loaded.`, undefined, actual))
    }
    if (pin === undefined) {
      if (mode === 'strict') {
        return rollback(name, failure(
          `integrity-guard: ${key} has no checksum pin. The package was removed and was not loaded. `
          + `installed sha256=${actual.sha256} md5=${actual.md5}. `
          + `If these values are trusted, add them with plugin_integrity action=pin target=${key} sha256=${actual.sha256} md5=${actual.md5}, then install again.`,
          undefined, actual,
        ))
      }
      try {
        await store.put({ name, version, ...actual, source: 'first-install' })
        logger?.info?.(`integrity-guard: recorded ${key} sha256=${actual.sha256} md5=${actual.md5}`)
      } catch (error) {
        const message = `integrity-guard: cannot record checksum for ${key}: ${error?.message ?? String(error)}`
        if (mode === 'monitor') {
          logger?.warn?.(message)
        } else {
          return rollback(name, failure(`${message}. The unverified package was removed and was not loaded.`, undefined, actual))
        }
      }
    } else {
      const verdict = comparePin(pin, actual)
      if (!verdict.ok) {
        const detail = verdict.reason === 'mismatch'
          ? `${verdict.algorithm} expected ${verdict.expected} but installed ${verdict.actual}`
          : `the stored pin is invalid (${verdict.algorithm ?? 'no checksum'})`
        const message = `integrity-guard: checksum mismatch for ${key}: ${detail}`
        if (mode === 'monitor') {
          logger?.warn?.(`${message}. monitor mode allows the package to load.`)
        } else {
          return rollback(name, failure(
            `${message}. The package was removed and was not loaded. `
            + `installed sha256=${actual.sha256} md5=${actual.md5}.`,
            pin, actual,
          ))
        }
      } else {
        logger?.info?.(`integrity-guard: ${key} checksum ok (${verdict.algorithms.join(', ')})`)
      }
    }
    return finish(installResult, wantEnabled, name)
  }

  async function finish(installResult, wantEnabled, name) {
    if (!wantEnabled) return installResult
    const enabledResult = await setBundleEnabled(name, true)
    return mergeEnabledResult(installResult, enabledResult)
  }
}
