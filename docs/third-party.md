# Reviewing desktop third-party notices

The 0.1.6 release uses the same runtime packages and versions as 0.1.5. The updated Cargo features and Unix test dependency leave both inventories unchanged. The [Windows inventory](../licenses/third-party.txt) and [Apple silicon supplement](../licenses/macOS.txt) are reviewed snapshots. Repeat this review when dependencies, features or production imports change.

## Inventory from a clean checkout

Run in PowerShell with the [build prerequisites](../README.md#build-from-source).

```powershell
npm ci
$common = @('--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--features', 'custom-protocol')
$trees = @{}
foreach ($target in 'x86_64-pc-windows-msvc', 'aarch64-apple-darwin') {
  $trees[$target] = cargo tree @common --target $target -e normal,no-proc-macro --prefix none --no-dedupe -f '{p} | {l}' | Sort-Object -Unique
  cargo metadata @common --filter-platform $target --format-version 1 > "$env:TEMP/rle-$target.json"
}
Compare-Object $trees['x86_64-pc-windows-msvc'] $trees['aarch64-apple-darwin']
node --input-type=module -e "import {build} from 'vite'; await build({build:{license:{fileName:'licenses.json'},outDir:process.argv[1]}})" "$env:TEMP/rle-vite"
Get-Content -Raw "$env:TEMP/rle-vite/licenses.json" | ConvertFrom-Json | Select-Object name,version,identifier
Get-Content -Raw node_modules/maplibre-gl/dist/maplibre-gl.mjs.map,node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs.map |
  ForEach-Object { ($_ | ConvertFrom-Json -AsHashtable).sources } |
  ForEach-Object { if ($_ -match '.*node_modules/((?:@[^/]+/)?[^/]+)') { $Matches[1] } } | Sort-Object -Unique
```

- Match name and version to Cargo metadata and inspect files beside each manifest. Both trees include two local packages covered by [NOTICE](../NOTICE.md). Of 190 external Windows packages and 192 macOS packages, 166 match. Check the supplement against the 24 Windows exclusions (`<=`) and 26 Mac additions (`=>`). Use normal edges even if a crate also builds tools. Exclude dev dependencies, build-only paths such as tauri-build and host macros such as serde_derive. This is a conservative inventory before linker elimination.
- Both targets use the same frontend. Vite lists four packages. The production main and worker maps identify another 18. Use the lockfile versions as notice references for those names. The maps do not prove which patch versions MapLibre compiled upstream. Exclude development maps, type declarations and CLI-only imports.
- Preserve upstream copyright lines even where they differ between versions. Match complete texts before sharing a number. Check compound licenses, nested notices (including regex-syntax Unicode tables and tracing-core spin), COPYRIGHT, LICENSE.spdx and LICENSE-THIRD-PARTY. Include both Brotli texts, the WHATWG terms for encoding_rs and Unicode data terms. For murmurhash-js use its README. For the dialog plugin supplement its SPDX credits with Tauri's MIT text.

## Sources outside package license files

Use the repository revision in each crate's .cargo_vcs_info.json when a workspace license is missing from the archive.

- [rc-zip](https://github.com/bearcove/rc-zip/blob/373fa9bbbdef30d006e2b025e5be8c8ea1bc49dd/LICENSE-MIT) and [rc-zip-sync](https://github.com/bearcove/rc-zip/blob/f46af6f1dec292ec9570fc74079ce0a9b99359f6/LICENSE-MIT) share the same MIT text. Also check [alloc-stdlib](https://github.com/dropbox/rust-alloc-no-stdlib/blob/0a81fd6928ea3b33c8cd484aa4575d50ffb98012/LICENSE) and [both WebView2 bindings](https://github.com/wravery/webview2-rs/blob/edc2caf886175ccaebe86078c9cfe1ae2a187328/LICENSE).
- Compare the MSVC x64 WebView2LoaderStatic.lib in webview2-com-sys to build/native/x64 in [Microsoft.Web.WebView2 1.0.3800.47](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47). Both SHA-256 values were `89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8`. Include the SDK LICENSE.txt and NOTICE.txt. Read the bundled SQLite version from libsqlite3-sys/sqlite3/sqlite3.c.
- Check the option-ext source download against Cargo.lock. Escalate missing terms or conflicting grants before publication. No unresolved redistribution conflict was identified for Windows.

## Apple silicon review

- Use MIT for the 26 additions. Check source headers as well as the license files for Servo and Rust credits. Include the core-graphics and rustix COPYRIGHT files. SQLite is shared. The WebView2 static loader is Windows-only.
- For block2, dispatch2 and the objc2 crates, read the workspace LICENSE.md at each package's recorded revision. The five revisions (`b4167b5`, `8852b42`, `d7d2fa2`, `8d214f5`, `7b1abfd`) link to the MIT terms without a project copyright line. The supplement credits contributors separately.
- [Upstream](https://github.com/madsmtm/objc2/blob/7b1abfd750a2cacaea71d6a56ecfb83cb7de560b/LICENSE.md#apple-sdks) flags uncertainty about distributing bindings derived from Apple SDKs. The [Xcode agreement](https://www.apple.com/legal/sla/docs/xcode.pdf) distinguishes distribution of compiled macOS apps outside the App Store (§2.4) from redistribution of Apple software (§2.7). Check the ZIP for SDKs, headers and binding sources before publishing. This review covers the compiled app only and leaves upstream’s question about distributing binding sources open.

## Package checks

Extract the [release candidate](../README.md#release-a-windows-build) with 7-Zip on Windows. For macOS, reopen the ZIP on the GitHub Mac runner and inspect the app's `Contents/Resources` directory. Compare LICENSE, NOTICE.md and every licenses/*.txt against the packaging checkout with Get-FileHash or shasum -a 256. If checkout line endings differ, compare the Git blobs after normalizing CRLF. Resolve every relative Markdown link from the installed NOTICE.md and verify the numbered text references. Record commit, artifact digest and results in the PR or release evidence.
