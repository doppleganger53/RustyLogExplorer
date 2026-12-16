# RustyLogExplorer roadmap

RustyLogExplorer is a Windows x64 app for RC flight review and ETHOS model inspection. The [latest Windows release](https://github.com/doppleganger53/RustyLogExplorer/releases/latest) may trail the features described on `main`.

## Current capabilities

- [Flight review](README.md#browse-compare-and-replay) covers aircraft libraries, telemetry plots, two-recording comparisons and GPS replay. [Site heatmaps and reception history](README.md#site-heatmaps-and-reception-history) combine readings across flights.
- Pilots can maintain [aircraft logbooks and archives](README.md#aircraft-logbooks-and-non-flight-archives) and generate [voice packs](README.md#voice-packs).
- [Model Explorer](README.md#model-explorer) uses the in-repository ETHOS decoder to compare backups, trace control and sensor connections, and check dependencies. [Verified coverage](docs/models/COMPATIBILITY.md#m4-verification-scope) starts at ETHOS 1.6.2 and spans ten board and format combinations. Sensor edits save to a new copy and are limited to eligible loose X20 Pro AW 0.1.37 files.

## Before the next Windows release

[Reconcile third-party notices](https://github.com/doppleganger53/RustyLogExplorer/issues/128) with the dependencies shipped in the Windows build. Update the bundled licenses and [notices](NOTICE.md), then verify the files and links in an extracted installer.

## Open work

[GitHub Issues](https://github.com/doppleganger53/RustyLogExplorer/issues) tracks status and acceptance criteria. The items below are grouped by workflow. Their order does not imply a release schedule.

| Workflow | What remains |
| --- | --- |
| Library | [Explain why a saved library could not reopen](https://github.com/doppleganger53/RustyLogExplorer/issues/51) and [identify the active recording when filenames match across libraries](https://github.com/doppleganger53/RustyLogExplorer/issues/59). |
| Telemetry | [Keep pinned readings visible on short, high-DPI screens](https://github.com/doppleganger53/RustyLogExplorer/issues/61) and [show both recordings' values, time offsets and differences within the selected flight](https://github.com/doppleganger53/RustyLogExplorer/issues/68). |
| Flight Map | [Show the replay interval and restore the selected flight in one click](https://github.com/doppleganger53/RustyLogExplorer/issues/69) after exploring the whole recording. |
| Model Explorer | [Repeat the v0.1.4 dependency check](https://github.com/doppleganger53/RustyLogExplorer/issues/89) against genuine models in an isolated Windows environment. The tested Sandbox blocked startup before any model opened. The packaged checks with synthetic models passed. |

<a id="like-for-like-milestone-acceptance"></a>

## Compatibility records

The [original SloppyLogExplorer comparisons](https://github.com/doppleganger53/RustyLogExplorer/blob/b0e89d2456ef4877de7f40509996761064f86d82/ROADMAP.md#like-for-like-milestone-acceptance) preserve the rewrite results and scope decisions. The [Model Explorer tracker](https://github.com/doppleganger53/RustyLogExplorer/issues/90) links the decoder and navigation acceptance records. For new comparisons, follow the [packaged QA guide](tools/qa/README.md).
