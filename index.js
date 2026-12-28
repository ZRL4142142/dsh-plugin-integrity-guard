/**
 * dsh-plugin-integrity-guard — checksum verification for profile plugins.
 *
 * The running Plugin Manager is wrapped so a newly installed bundle is first
 * placed on disk without being activated, hashed, compared with the profile's
 * pin manifest, and only then activated. A mismatch or an unpinned package in
 * strict mode is removed without ever loading its Host code.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { hashTree } from './lib/checksum.js'
import { comparePin, createInstallGuard } from './lib/guard.js'
import { PinStore, normalizePin, parseTarget, pinKey } from './lib/store.js'

const TOOL_NAME = 'plugin_integrity'
const DEFAULTS = {
  mode: 'strict',
  manifest: 'plugin-checksums.json',
  verifyOnStartup: true,
  baselineOnFirstRun: true,
}

export const name = 'dsh-plugin-integrity-guard'
export const inject = ['pluginManager', 'profileContext']

/** Resolve the configured manifest relative to the profile directory. */
function manifestPathOf(profileDir, configured) {
  return isAbsolute(configured) ? configured : resolve(profileDir, configured)
}

/**
 * Resolve a dependency's package directory the way DSH does: Node's own
 * node_modules lookup from the installation anchor and then the profile.
 * This avoids requiring the package to export `./package.json`.
 */
function resolveInstalledDir(packageName, installAnchor, profileDir) {
  for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {
    for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
      const candidate = join(searchPath, packageName)
      if (existsSync(join(candidate, 'package.json'))) return candidate
    }
  }
  throw new Error(`integrity-guard: cannot resolve package ${packageName} from the installation or ${profileDir}`)
}

/** Convert a verification list into a compact summary. */
function summarize(results) {
  const counts = {}
  for (const row of results) counts[row.state] = (counts[row.state] ?? 0) + 1
  return { total: results.length, ...counts }
}

/** JSON text for one tool result. */
function json(value) {
  return JSON.stringify(value, null, 2)
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const mode = config.mode
  const profile = ctx.get('profileContext')
  if (profile === undefined) throw new Error('integrity-guard: profileContext is unavailable')
  const manifestPath = manifestPathOf(profile.dir, config.manifest)
  const store = new PinStore(manifestPath)
  const manager = ctx.pluginManager
  if (manager === undefined) throw new Error('integrity-guard: pluginManager is unavailable')

  const original = {
    installBundle: manager.installBundle,
    setBundleEnabled: manager.setBundleEnabled,
    removeBundle: manager.removeBundle,
    listBundles: manager.listBundles,
  }
  if (typeof original.installBundle !== 'function' || typeof original.setBundleEnabled !== 'function'
    || typeof original.removeBundle !== 'function' || typeof original.listBundles !== 'function') {
    throw new Error('integrity-guard: the running pluginManager does not expose the expected installation methods')
  }

  /** Locate and hash one installed profile bundle, checking the version that was installed. */
  async function digestInstalled(bundleName, version) {
    const dir = resolveInstalledDir(bundleName, profile.installAnchor, profile.dir)
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    if (manifest.version !== version) {
      throw new Error(`resolved ${bundleName} at ${dir} reports version ${String(manifest.version)} instead of ${version}`)
    }
    const digest = await hashTree(dir)
    return { ...digest, dir }
  }

  /** The profile-installed bundles known to the manager. */
  async function installedBundles() {
    const rows = await original.listBundles.call(manager)
    return rows.filter(row => row.availability === 'profile' && row.installed === true && typeof row.version === 'string')
  }

  /** Hash and compare selected installed bundles. */
  async function verifyInstalled({ names, baseline = false } = {}) {
    const rows = (await installedBundles()).filter(row => names === undefined || names.includes(row.name))
    const results = []
    for (const row of rows) {
      const key = pinKey(row.name, row.version)
      let actual
      try {
        actual = await digestInstalled(row.name, row.version)
      } catch (error) {
        results.push({ name: row.name, version: row.version, state: 'unreadable', error: error?.message ?? String(error) })
        continue
      }
      let pin
      try {
        pin = await store.get(row.name, row.version)
      } catch (error) {
        results.push({ name: row.name, version: row.version, state: 'manifest-error', error: error?.message ?? String(error), ...actual })
        continue
      }
      if (pin === undefined) {
        if (baseline && (mode === 'tofu' || mode === 'monitor')) {
          try {
            await store.put({ name: row.name, version: row.version, ...actual, source: 'startup-baseline' })
            results.push({ name: row.name, version: row.version, state: 'baseline', sha256: actual.sha256, md5: actual.md5, files: actual.files, bytes: actual.bytes })
          } catch (error) {
            results.push({ name: row.name, version: row.version, state: 'baseline-failed', error: error?.message ?? String(error), ...actual })
          }
          continue
        }
        results.push({ name: row.name, version: row.version, state: 'unpinned', sha256: actual.sha256, md5: actual.md5, files: actual.files, bytes: actual.bytes })
        continue
      }
      const verdict = comparePin(pin, actual)
      if (verdict.ok) {
        results.push({ name: row.name, version: row.version, state: 'ok', checked: verdict.algorithms, sha256: actual.sha256, md5: actual.md5, files: actual.files, bytes: actual.bytes })
      } else if (verdict.reason === 'mismatch') {
        results.push({ name: row.name, version: row.version, state: 'mismatch', algorithm: verdict.algorithm, expected: verdict.expected, actual: verdict.actual, sha256: actual.sha256, md5: actual.md5 })
      } else {
        results.push({ name: row.name, version: row.version, state: 'invalid-pin', error: `stored pin for ${key} is invalid`, sha256: actual.sha256, md5: actual.md5 })
      }
    }
    return results
  }

  /** Compact current pin/installed overview without hashing package contents. */
  async function statusView() {
    const entries = await store.list()
    const rows = await installedBundles()
    return {
      mode,
      manifest: manifestPath,
      pins: entries,
      installed: rows.map(row => {
        const pin = entries[pinKey(row.name, row.version)]
        return { name: row.name, version: row.version, enabled: row.enabled, pin: pin === undefined ? 'missing' : 'present' }
      }),
    }
  }

  // Wrap only the running manager instance. `updateBundle` calls this method
  // through the instance, so it follows the same pre-activation check.
  const guard = createInstallGuard({
    mode,
    store,
    logger: ctx.logger,
    install: (spec, options) => original.installBundle.call(manager, spec, options),
    setBundleEnabled: bundleName => original.setBundleEnabled.call(manager, bundleName, true),
    removeBundle: bundleName => original.removeBundle.call(manager, bundleName),
    digestInstalled,
  })
  let queue = Promise.resolve()
  const guardedInstall = (spec, options) => {
    const run = queue.then(() => guard(spec, options))
    queue = run.catch(() => {})
    return run
  }
  manager.installBundle = guardedInstall
  ctx.effect(() => () => {
    if (manager.installBundle === guardedInstall) manager.installBundle = original.installBundle
  }, 'integrity-guard: restore pluginManager.installBundle')

  // Baseline and check already-installed bundles without delaying profile boot.
  if (config.verifyOnStartup) {
    const startup = verifyInstalled({ baseline: config.baselineOnFirstRun })
      .then(results => {
        const summary = summarize(results)
        const problems = results.filter(row => ['unpinned', 'mismatch', 'invalid-pin', 'unreadable', 'manifest-error', 'baseline-failed'].includes(row.state))
        if (problems.length === 0) {
          ctx.logger?.info?.(`integrity-guard: startup check ${JSON.stringify(summary)}`)
        } else {
          ctx.logger?.warn?.(`integrity-guard: startup check found problems ${JSON.stringify(summary)}; run plugin_integrity action=verify for details`)
        }
      })
      .catch(error => ctx.logger?.warn?.(`integrity-guard: startup check failed: ${error?.message ?? String(error)}`))
    void startup
  }

  /** A profile-changing tool action needs the same escalation the plugin manager asks for. */
  async function requireApproval(exec, justification) {
    const sandboxPolicy = ctx.get('sandboxPolicy')
    const policy = sandboxPolicy?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
    if (policy?.mode === 'danger-full-access') return
    const approver = ctx.get('approval')
    if (approver === undefined || exec.agent === undefined) {
      throw new Error('integrity-guard: this profile change needs approval, but no approval channel is available')
    }
    const outcome = await approver.request({
      agent: exec.agent,
      toolName: TOOL_NAME,
      callId: exec.callId,
      reason: justification,
      signal: exec.signal,
    })
    if (outcome !== 'allowed-once') throw new Error(`integrity-guard: checksum change was not approved (${String(outcome)})`)
    exec.signal.throwIfAborted()
  }

  /** Resolve the version of an installed bundle by name. */
  async function installedVersion(bundleName) {
    const row = (await installedBundles()).find(item => item.name === bundleName)
    if (row === undefined) throw new Error(`integrity-guard: ${bundleName} is not an installed profile bundle`)
    return row.version
  }

  ctx.inject(['tools'], scope => {
    scope.tools.register({
      name: TOOL_NAME,
      description:
        'Inspect or change the checksum pins used by dsh-plugin-integrity-guard. Installation and update checks run automatically: '
        + 'strict removes an unpinned package before it loads, tofu records the first installed version and blocks later mismatches, '
        + 'monitor only logs. Actions: status lists pins and installed bundles; verify hashes every installed bundle (or target name); '
        + 'hash computes sha256/md5 for an installed bundle name or an absolute path; pin saves name@version with optional sha256/md5 '
        + '(omitting both trusts the currently installed version); unpin removes name@version. Pin changes modify the profile and require approval.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'verify', 'hash', 'pin', 'unpin'],
            description: 'Operation to perform.',
          },
          target: {
            type: 'string',
            description: 'Bundle name for verify/hash, or package name@version for pin/unpin.',
          },
          sha256: { type: 'string', description: 'Expected lowercase/uppercase 64-character SHA-256 hex digest for pin.' },
          md5: { type: 'string', description: 'Expected lowercase/uppercase 32-character MD5 hex digest for pin.' },
          path: { type: 'string', description: 'Absolute directory to hash for action=hash; read-only and skips node_modules/.git.' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        switch (args.action) {
          case 'status':
            return json(await statusView())
          case 'verify': {
            const names = args.target === undefined ? undefined : [args.target]
            const results = await verifyInstalled({ names })
            return json({ mode, manifest: manifestPath, summary: summarize(results), results })
          }
          case 'hash': {
            if (args.path !== undefined) {
              const target = resolve(args.path)
              return json({ path: target, ...(await hashTree(target)) })
            }
            if (args.target === undefined) throw new Error('integrity-guard: hash needs target or path')
            const version = await installedVersion(args.target)
            const digest = await digestInstalled(args.target, version)
            return json({ target: pinKey(args.target, version), ...digest })
          }
          case 'pin': {
            if (args.target === undefined) throw new Error('integrity-guard: pin needs target name@version')
            const { name: bundleName, version } = parseTarget(args.target)
            const key = pinKey(bundleName, version)
            await requireApproval(exec, `plugin_integrity pin ${key}; this writes ${manifestPath} for the current profile.`)
            let actual
            try {
              actual = await digestInstalled(bundleName, version)
            } catch {
              actual = undefined
            }
            let entry
            if (args.sha256 === undefined && args.md5 === undefined) {
              if (actual === undefined) throw new Error(`integrity-guard: ${key} is not installed at that version; provide sha256 and/or md5`)
              entry = { name: bundleName, version, ...actual }
            } else {
              entry = {
                name: bundleName,
                version,
                ...(args.sha256 === undefined ? {} : { sha256: args.sha256 }),
                ...(args.md5 === undefined ? {} : { md5: args.md5 }),
              }
              normalizePin(entry)
              if (actual !== undefined) {
                const verdict = comparePin(entry, actual)
                if (!verdict.ok) {
                  throw new Error(`integrity-guard: the supplied checksum does not match installed ${key} (${verdict.algorithm ?? 'invalid'}); nothing was saved`)
                }
                entry = { ...entry, sha256: actual.sha256, md5: actual.md5, files: actual.files, bytes: actual.bytes }
              }
            }
            const saved = await store.put({ ...entry, source: 'manual' })
            return json({ saved })
          }
          case 'unpin': {
            if (args.target === undefined) throw new Error('integrity-guard: unpin needs target name@version')
            const { name: bundleName, version } = parseTarget(args.target)
            await requireApproval(exec, `plugin_integrity unpin ${pinKey(bundleName, version)}; this removes its checksum pin from ${manifestPath}.`)
            const deleted = await store.delete(bundleName, version)
            return json({ removed: deleted, target: pinKey(bundleName, version) })
          }
          default:
            throw new Error(`integrity-guard: unknown action ${String(args.action)}`)
        }
      },
    })
  })
}
