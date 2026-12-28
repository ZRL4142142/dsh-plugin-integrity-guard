/**
 * Deterministic fingerprints of an installed plugin directory.
 *
 * The digest covers every regular file and symbolic link below the package
 * root, except `node_modules` and `.git`. Paths are encoded as length-prefixed
 * UTF-8 frames so that names can never collide with file contents. Timestamps,
 * ownership and file modes are deliberately omitted so a package packed on
 * another machine can produce the same fingerprint.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readlink } from 'node:fs/promises'
import path from 'node:path'

const HEADER = Buffer.from('dsh-plugin-tree-v1\0', 'utf8')
const SKIPPED = new Set(['node_modules', '.git'])

/** Update every algorithm with one length-prefixed frame. */
function frame(hashes, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  const size = Buffer.allocUnsafe(4)
  size.writeUInt32BE(bytes.length)
  for (const hash of hashes) {
    hash.update(size)
    hash.update(bytes)
  }
}

/** Feed one file's header and content into both digests. */
async function hashFile(hashes, absolute, relative, size) {
  frame(hashes, 'F')
  frame(hashes, relative)
  frame(hashes, String(size))
  let read = 0
  for await (const chunk of createReadStream(absolute)) {
    read += chunk.length
    for (const hash of hashes) hash.update(chunk)
  }
  if (read !== size) throw new Error(`file changed while hashing: ${relative}`)
}

/** Collect relative paths below one directory, following no symbolic link. */
async function walk(root, relativeDir, entries) {
  const absoluteDir = relativeDir === '' ? root : path.join(root, relativeDir)
  const items = await readdir(absoluteDir, { withFileTypes: true })
  for (const item of items) {
    if (SKIPPED.has(item.name)) continue
    const relative = (relativeDir === '' ? item.name : `${relativeDir}/${item.name}`).split(path.sep).join('/')
    const absolute = path.join(root, relative)
    const info = await lstat(absolute)
    if (info.isDirectory()) await walk(root, relative, entries)
    else if (info.isFile()) entries.push({ type: 'file', relative, absolute, size: info.size })
    else if (info.isSymbolicLink()) entries.push({ type: 'link', relative, absolute })
  }
}

/**
 * Hash one package directory.
 * @param {string} root Absolute package directory.
 * @returns {Promise<{ sha256: string, md5: string, files: number, bytes: number }>}
 */
export async function hashTree(root) {
  const hashes = [createHash('sha256'), createHash('md5')]
  for (const hash of hashes) hash.update(HEADER)
  const entries = []
  await walk(root, '', entries)
  entries.sort((left, right) => Buffer.compare(Buffer.from(left.relative), Buffer.from(right.relative)))
  let files = 0
  let bytes = 0
  for (const entry of entries) {
    if (entry.type === 'file') {
      await hashFile(hashes, entry.absolute, entry.relative, entry.size)
      files += 1
      bytes += entry.size
    } else {
      const target = await readlink(entry.absolute)
      frame(hashes, 'L')
      frame(hashes, entry.relative)
      frame(hashes, target)
    }
  }
  return {
    sha256: hashes[0].digest('hex'),
    md5: hashes[1].digest('hex'),
    files,
    bytes,
  }
}

/** True when a string is a lowercase or uppercase digest of the expected width. */
export function isDigest(value, algorithm) {
  if (typeof value !== 'string') return false
  const width = algorithm === 'sha256' ? 64 : algorithm === 'md5' ? 32 : 0
  return width > 0 && new RegExp(`^[0-9a-fA-F]{${width}}$`).test(value)
}
