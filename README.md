# 插件完整性校验（dsh-plugin-integrity-guard）

[中文](#中文) | [English](#english)

在 DSH 运行中的 Plugin Manager 安装或更新插件时，先以“不激活”的方式装到磁盘，计算插件目录的 SHA-256 与 MD5 指纹，和当前 profile 的校验清单比对，通过后才启用。未通过校验的插件不会加载其 Host 代码，并被回滚删除。

## 行为

- 拦截 `pluginManager.installBundle`（运行中的实例），因此覆盖 Web 的 Plugins 页面安装、agent 的 `plugin_manager` 工具安装，以及 `updateBundle` 内部的安装步骤。
- 指纹是整个插件目录的确定性树哈希（编码格式 `dsh-plugin-tree-v1`），跳过 `node_modules` 和 `.git`；`node_modules` 里的依赖不在校验范围内。
- 校验清单默认保存在当前 profile 目录的 `plugin-checksums.json`。
- 启动时在后台校验已安装插件，不阻塞启动；发现问题只记录告警，不强制卸载。
- 提供 `plugin_integrity` 工具管理指纹。

## 模式（配置项 `mode`）

| 值 | 行为 |
|---|---|
| `strict`（默认） | 安装前必须已有该 `包名@版本` 的固定指纹；没有或比对失败都回滚，且不加载。 |
| `tofu` | 首次见到 `包名@版本` 时记录指纹并允许加载；之后同一版本再次安装时比对，不一致则回滚。如果不想每次新版本都手动固定指纹，可切到这个模式。 |
| `monitor` | 只记录和告警，不阻止安装。 |

首次启用本插件的 `tofu` / `monitor` 模式时，会把当时已安装的 profile 插件记录为基线（`baselineOnFirstRun`）。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖本插件的行：

```yaml
- id: dsh-plugin-integrity-guard
  name: dsh-plugin-integrity-guard
  config:
    mode: strict          # tofu | strict | monitor
    manifest: plugin-checksums.json
    verifyOnStartup: true
    baselineOnFirstRun: false
```

## 工具 `plugin_integrity`

- `status`：查看模式、清单、已固定的指纹和每个已安装插件的固定状态（不计算大目录）。
- `verify`：重新计算并比对已安装插件；可带 `target` 指定包名。
- `hash`：对已安装插件包名或任意绝对目录 `path` 计算 SHA-256 / MD5（只读，跳过 `node_modules`、`.git`）。
- `pin`：用 `target=包名@版本` 写入固定指纹；可带 `sha256` / `md5`。都不带时会信任当前已安装的该版本并记录。提供的指纹若与当前安装不符则拒绝写入。
- `unpin`：删除 `target=包名@版本` 的固定指纹。

`pin` / `unpin` 会修改 profile 文件，和插件管理操作一样要求审批。

在默认的 `strict` 模式下第一次安装新插件会失败，但错误里会给出该包的实际 SHA-256 / MD5。确认可信后用 `plugin_integrity` 的 `pin` 写入，再重新安装。`tofu` 模式不会卡住首次安装。

## 限制

- 只覆盖运行中的 DSH 进程里的 Plugin Manager。`dsh plugin ...` 命令、直接 `pnpm add`、或停止期间的安装不会在安装当下被拦截；它们会在下次启动检查或手动 `verify` 时报告。
- 包装依赖当前版本 `pluginManager` 的实例方法；如果插件管理自身被重启/替换，需要重新启用本插件以重新包装。
- 只校验 profile 直接依赖中的插件包文件；插件运行时加载的 npm 依赖（`node_modules`）和插件在安装后自行改写的文件不在承诺范围内。
- 校验清单本身在 profile 目录中；能改写该目录的实体也能改写清单，这不是对抗本机 root/完全文件访问的隔离边界。
- 本插件不修改 pnpm 的仓库完整性校验；它补充的是用户可固定、可核对的本地指纹。
- 关闭或移除本插件后，安装拦截随之消失；校验清单文件保留。

## English

When DSH's running Plugin Manager installs or updates a plugin, this bundle first puts the package on disk **without activating it**, hashes the package directory with SHA-256 and MD5, and compares the result with the current profile's checksum manifest. Only a matching package is enabled. A rejected package is rolled back and its Host code is never loaded.

### Behavior

- Wraps the running `pluginManager.installBundle`, covering the Web **Plugins** page, the agent's `plugin_manager` tool, and the installation step inside `updateBundle`.
- The fingerprint is a deterministic tree hash of the package (`dsh-plugin-tree-v1`), skipping `node_modules` and `.git`. Dependencies under `node_modules` are not covered.
- The manifest defaults to `plugin-checksums.json` in the current profile directory.
- A background startup check verifies installed bundles without blocking boot. Findings are logged; startup does not uninstall anything.
- The `plugin_integrity` tool inspects and manages pins.

### Modes

| Value | Behavior |
|---|---|
| `strict` (default) | A matching pin for `name@version` must already exist. Missing pins and mismatches are rolled back before loading. |
| `tofu` | The first install of `name@version` records its fingerprint and proceeds; later reinstallations of that version must match. Use this if you do not want to pin every new version manually. |
| `monitor` | Only records and warns; never blocks. |

In `tofu` or `monitor` mode, the first activation records the then-installed profile bundles as a baseline when `baselineOnFirstRun` is true.

### Configuration

Override the bundle row in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-plugin-integrity-guard
  name: dsh-plugin-integrity-guard
  config:
    mode: strict          # strict | tofu | monitor
    manifest: plugin-checksums.json
    verifyOnStartup: true
    baselineOnFirstRun: false
```

### Tool

- `status` — show the mode, manifest, pins, and whether each installed bundle has a pin (no large hashing).
- `verify` — hash and compare installed bundles; optionally pass a bundle name as `target`.
- `hash` — hash an installed bundle name or any absolute directory `path` (read-only; skips `node_modules` and `.git`).
- `pin` — save a pin for `target=name@version`, optionally with `sha256` / `md5`. With neither hash it trusts the currently installed version. Supplied hashes that do not match the installed package are refused.
- `unpin` — delete the pin for `target=name@version`.

`pin` and `unpin` modify profile files and require approval, like plugin management operations.

In `strict` mode, the first install of a new plugin fails with the package's actual SHA-256 and MD5. If those values are trusted, pin them with `plugin_integrity` and install again.

### Limitations

- Covers only the Plugin Manager of the running DSH process. `dsh plugin ...`, a direct `pnpm add`, or an installation while DSH is stopped is not blocked at install time; the next startup check or a manual `verify` reports it.
- The wrapper depends on the current `pluginManager` instance. If plugin management is restarted or replaced, re-enable this bundle so it wraps the new instance.
- Only files of profile-installed plugin packages are verified. Runtime dependencies under `node_modules` and files a plugin rewrites after installation are out of scope.
- The manifest lives in the profile directory. Anything able to rewrite that directory can also rewrite the manifest; this is not an isolation boundary against local root or full filesystem access.
- This bundle does not change pnpm's registry integrity verification; it adds local, user-checkable fingerprints.
- The details page and icon are delivered as package resources, but their rendered appearance should be checked in the Web UI.

Licensed under the MIT License.
