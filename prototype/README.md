# Static module experiment

This developer-only probe takes explicit repository-relative entry paths. It reads Git-tracked JS, JSX, TS, TSX, MJS, CJS, MTS and CTS under `src/`. It follows static relative ESM imports (including types) and re-exports, trying exact paths, extensions and directory indexes in that order. The result contains sorted, deduplicated file edges and unreachable source paths. Exit codes are 0 for no unreachable files, 1 for candidates and 2 for input or parser errors. The experiment assumes a trusted, case-correct checkout with ordinary UTF-8 filenames and no links.

The existing JS CLI remains the reference for full analysis. `reference.mjs` is a smaller TypeScript parser control for this experiment. Each side parses a reachable file once. The Rust side reads Oxc's module record. A shared resolution contract keeps the trial limited to tracked paths. Missing targets, packages, dynamic imports, CommonJS calls, TypeScript aliases and Vite transformations are out of scope. Neither probe discovers test, HTML or Worker entries, interprets ignores, nor reports the other Knip categories. Never delete files based on this output.

## Reproduce

From the project root after installing JS dependencies, use these commands.

```sh
cargo build --locked --manifest-path prototype/Cargo.toml
node --test prototype/test.mjs
cargo build --release --locked --manifest-path prototype/Cargo.toml
repo=$PWD
# In the root of an isolated Git checkout with a tracked src/main.ts
node "$repo/prototype/reference.mjs" src/main.ts
"$repo/prototype/target/release/unused-check-probe" src/main.ts
```

The test compares both implementations and a staged launcher on a cycle, a type import, directory resolution, an orphan, a connected file, a missing entry and invalid syntax. It also checks failure when the platform package is absent. The experiment uses Cargo's default target directory unless `CARGO_TARGET_DIR` is set.

## Profile before porting

A temporary instrumented copy of the full JS CLI measured seven isolated checkouts on Linux x64. Median time through JSON formatting was 2,110 ms. Node startup and module loading accounted for 448 ms. Median phase times were 514 ms for the asset graph, 130 ms for imports, 231 ms for exports, 15 ms for dependency checks and 746 ms for semantic member checks. Medians are independent. Timers around explicit TypeScript calls measured 429 ms for source creation (125 calls, 62 distinct filename strings), 178 ms for program creation and 45 ms for resolution. Timed synchronous file reads and metadata calls totaled 40 ms. These nested timings overlap the phases and omit internal compiler calls. Absolute and relative spellings can identify the same file.

The next JS control should reuse immutable parsed sources where safe and cache resolution by importer and compiler settings. Avoid sharing mutable bound nodes between incompatible programs. For a Rust follow-up, evaluate Oxc semantic bindings for alias and shadowing checks, then Oxc Resolver with pnpm workspace, Vite alias and TypeScript paths fixtures. TypeScript type-level behavior still needs an independent parity check.

## Measurement

The table compares **only the static graph slice**. It includes process startup, Git enumeration, source reads, parsing, resolution, traversal and JSON output. All runs used the same Linux x64 host and release binary. Each cell is median cold ms / median warm ms / maximum RSS MiB. A small native parent used a monotonic clock and Linux `wait4`. RSS is a process high-water mark, not the sum of simultaneous launcher and child memory. Each cold sample requested source page eviction with `POSIX_FADV_DONTNEED`. OS metadata, executable and library caches could remain warm. Warm runs are also fresh processes. Three cold and three warm launches per command alternated with rotating command order. This is exploratory, especially for short processes.

| Case | Edges | Unreachable | TS control | Rust | Node + Rust |
| --- | ---: | ---: | ---: | ---: | ---: |
| App 1 | 10 | 0 | 582.7 / 504.7 / 109.4 | 5.6 / 4.7 / 2.9 | 65.4 / 69.6 / 29.3 |
| App 2 | 1 | 0 | 607.8 / 481.4 / 103.9 | 7.9 / 6.9 / 2.7 | 80.8 / 70.0 / 29.3 |
| App 3 | 55 | 8 | 689.8 / 493.1 / 106.5 | 9.5 / 7.2 / 2.6 | 123.0 / 77.3 / 29.3 |
| App 4 | 22 | 4 | 502.6 / 530.4 / 105.9 | 8.2 / 7.7 / 2.7 | 75.2 / 80.2 / 29.3 |
| App 5 | 2 | 0 | 594.4 / 582.3 / 104.5 | 7.2 / 5.1 / 2.6 | 83.8 / 65.6 / 29.4 |
| App 6 | 3 | 9 | 602.2 / 406.8 / 103.7 | 7.9 / 5.6 / 2.6 | 58.9 / 53.3 / 29.3 |
| App 7 | 5 | 4 | 600.9 / 584.4 / 105.6 | 7.6 / 4.8 / 2.5 | 64.7 / 63.4 / 29.4 |
| 100 files | 98 | 1 | 440.3 / 480.7 / 95.0 | 24.4 / 5.4 / 2.3 | 123.3 / 64.8 / 29.3 |
| 1000 files | 998 | 1 | 822.4 / 476.0 / 111.3 | 195.0 / 16.3 / 2.9 | 224.1 / 69.3 / 29.3 |
| 5000 files | 4998 | 1 | 2062.8 / 639.7 / 114.5 | 1149.8 / 69.5 / 4.5 | 840.7 / 124.9 / 29.4 |

Each app used a fixed local checkout and its primary HTML module as the only entry. The synthetic chains use tracked paths `src/m00000.ts` through `src/m{N-1}.ts` with five-digit indices. Each file declares `export const v{i}:number={i};`. Files before index N−2 also re-export the next module via an extensionless relative path. Entry zero reaches N−1 files and N−2 edges. The last file is isolated.

The three commands returned identical JSON and statuses for all inputs. The synthetic oracle found exactly the single orphan at each size. Adding a tracked isolated TS file to each app and then importing it from the entry produced the expected path deltas in all seven cases. No false positives or misses occurred against the bounded oracle. Against the full JS baseline, the single-entry probes report **25 additional paths** in four apps, including tests and additional runtime entries. Four baseline and four linked cases consequently exit 1 instead of 0. There are no known missed injected orphans. This comparison cannot establish recall for unknown real-world defects.

## Local npm rehearsal and next steps

`stage.mjs` takes a native binary for the current host, an existing empty staging directory and a reviewed third-party notices file. It creates private CLI and platform package directories with exact matching optional dependency versions. Run `npm pack --ignore-scripts` in each directory, then `npm install --offline --ignore-scripts --no-audit --no-fund` with both local tarball paths in a clean consumer. The CLI resolves the platform package without a shell or install hook. Git and Node are required on the consumer host. Missing optional dependencies produce an error. There is no download or compile fallback.

Linux x64 glibc was packed and installed locally. The manifest design also targets Linux musl, macOS and Windows, each on x64 and arm64. The Linux launcher assumes musl when glibc is absent. Verify actual binaries, supported libc baselines, executable permissions and package-manager platform selection on every target before distribution. No registry publication or cross-target release automation is included.

The locked Cargo metadata for 82 third-party packages lists MIT, Apache-2.0, Unicode-3.0 and Unlicense alternatives. The local native tarball included upstream license texts and notices, using the upstream Oxc MIT license at its crate source revision for crates missing a license file. Review target-specific notices, attribution and redistribution obligations before any release.

Keep the full JS CLI and its 18-category comparison fixtures during migration. Next add pnpm/Vite roots, HTML, CSS, assets and ignores with evidence paths. Keep GitHub Actions and Cloudflare independently switchable. Recheck multi-entry app parity, dynamic warnings, memory and end-to-end time before deciding on a production implementation.
