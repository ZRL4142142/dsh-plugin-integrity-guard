# Changelog

## 0.1.0 — 2026-12-28

- Initial release.
- Verify SHA-256 and MD5 tree fingerprints before a newly installed or updated plugin is activated.
- Add `strict`, `tofu`, and `monitor` policies with rollback for rejected packages.
- Add the `plugin_integrity` tool for status, verification, hashing, pinning, and unpinning.
- Add a background startup check and baseline pins for already-installed bundles.
