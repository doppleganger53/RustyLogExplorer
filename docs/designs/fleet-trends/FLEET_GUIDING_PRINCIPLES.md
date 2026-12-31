# Fleet and Trends guiding principles

Give pilots an optional tool for monitoring equipment health and exploring performance across recorded flights. The fleet comprises all aircraft with recordings in the open Telemetry Library.

- **KISS (Keep It Simple, Stupid).** Build a solid relational foundation and the smallest useful set of features. Leave room for later iterations.
- Treat this implementation as proper software development, not vibdecoding.
- **Design for informed pilots.** Favor information density, familiar terminology and efficient navigation. Make supporting detail available on demand.
- **Support exploration alongside monitoring.** Let pilots investigate their own questions independently of findings.
- **Show coverage.** Distinguish elapsed time, recorded flights, samples and data points. Allow for gaps in logging and long intervals between reviews.
- **Preserve the evidence.** Every sample is eligible unless the pilot marks it as an anomaly. Preserve the original reading.
- **Share one data model.** Use telemetry CSVs alone. Give aircraft, recorded flights, sensors and channels stable identities. A channel can be tracked without a confirmed sensor association.
- **Give each task one home.** The Library owns flight identification and inspection, Fleet Management owns setup, and Trends owns analysis.
- **Minimize administrative overhead.** Apply sensible defaults, reuse decisions and keep deliberate configuration easy to change.
- **Keep logbooks export-only.** Choose columns per aircraft and export to Excel, Google Sheets or Markdown.

[Domain glossary](DOMAIN_GLOSSARY.md) · [Phase plan](FLEET_PHASE_PLAN.md) · [Scope and use cases](PHASE_0_SCENARIOS.md)
