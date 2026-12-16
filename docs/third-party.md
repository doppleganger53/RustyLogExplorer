# Reviewing Windows third-party notices

The 0.1.5 inventory uses the locks from `0dc379b7a619fa5c3e70f9398f0161dbdb8da67a` with only the application version changed. The [installed inventory](../licenses/third-party.txt) is a reviewed snapshot. Repeat this review when dependencies, features or production imports change.

## Inventory from a clean checkout

Run in PowerShell with the [build prerequisites](../README.md#build-from-source).

```powershell
npm ci
$target = 'x86_64-pc-windows-msvc'
$common = @('--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--features', 'custom-protocol')
cargo tree @common --target $target -e normal,no-proc-macro --prefix none --no-dedupe -f '{p} | {l}' | Sort-Object -Unique
cargo metadata @common --filter-platform $target --format-version 1 > "$env:TEMP/rle-metadata.json"
node --input-type=module -e "import {build} from 'vite'; await build({build:{license:{fileName:'licenses.json'},outDir:process.argv[1]}})" "$env:TEMP/rle-vite"
Get-Content -Raw "$env:TEMP/rle-vite/licenses.json" | ConvertFrom-Json | Select-Object name,version,identifier
Get-Content -Raw node_modules/maplibre-gl/dist/maplibre-gl.mjs.map,node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs.map |
  ForEach-Object { ($_ | ConvertFrom-Json -AsHashtable).sources } |
  ForEach-Object { if ($_ -match '.*node_modules/((?:@[^/]+/)?[^/]+)') { $Matches[1] } } | Sort-Object -Unique
```

- Match name and version to Cargo metadata and inspect files beside each manifest. The tree includes two local packages covered by [NOTICE](../NOTICE.md) and 190 external packages. Use normal edges even if a crate also builds tools. Exclude dev dependencies, build-only paths such as tauri-build and host macros such as serde_derive. This is a conservative inventory before linker elimination.
- Vite lists four packages. The production main and worker maps identify another 18. Use the lockfile versions as notice references for those names. The maps do not prove which patch versions MapLibre compiled upstream. Exclude development maps, type declarations and CLI-only imports.
- Preserve upstream copyright lines even where they differ between versions. Match complete texts before sharing a number. Check compound licenses, nested notices (including regex-syntax Unicode tables and tracing-core spin), COPYRIGHT, LICENSE.spdx and LICENSE-THIRD-PARTY. Include both Brotli texts, the WHATWG terms for encoding_rs and Unicode data terms. For murmurhash-js use its README. For the dialog plugin supplement its SPDX credits with Tauri's MIT text.

## Sources outside package license files

Use the repository revision in each crate's .cargo_vcs_info.json when a workspace license is missing from the archive.

- [rc-zip](https://github.com/bearcove/rc-zip/blob/373fa9bbbdef30d006e2b025e5be8c8ea1bc49dd/LICENSE-MIT) and [rc-zip-sync](https://github.com/bearcove/rc-zip/blob/f46af6f1dec292ec9570fc74079ce0a9b99359f6/LICENSE-MIT) share the same MIT text. Also check [alloc-stdlib](https://github.com/dropbox/rust-alloc-no-stdlib/blob/0a81fd6928ea3b33c8cd484aa4575d50ffb98012/LICENSE) and [both WebView2 bindings](https://github.com/wravery/webview2-rs/blob/edc2caf886175ccaebe86078c9cfe1ae2a187328/LICENSE).
- Compare the MSVC x64 WebView2LoaderStatic.lib in webview2-com-sys to build/native/x64 in [Microsoft.Web.WebView2 1.0.3800.47](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47). Both SHA-256 values were `89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8`. Include the SDK LICENSE.txt and NOTICE.txt. Read the bundled SQLite version from libsqlite3-sys/sqlite3/sqlite3.c.
- Check the option-ext source download against Cargo.lock. Escalate missing terms or conflicting grants before publication. No unresolved redistribution conflict was identified in this review.

## Installer check

Extract the [release candidate](../README.md#release-a-windows-build) with 7-Zip. Compare LICENSE, NOTICE.md and every licenses/*.txt against the packaging checkout with Get-FileHash. If checkout line endings differ, compare the Git blobs after normalizing CRLF. Resolve every relative Markdown link from the installed NOTICE.md and verify the numbered text references. Record commit, installer digest and results in the PR or release evidence.
