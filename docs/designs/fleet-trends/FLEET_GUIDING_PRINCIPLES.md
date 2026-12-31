# Fleet and Trends guiding principles

Give pilots an optional analytical tool for monitoring equipment health and exploring performance across recorded flights.

- **KISS (Keep It Simple, Stupid).** Build a solid relational foundation and the smallest useful set of features. Leave room for later iterations.
- Treat this implementation as proper software development, not vibdecoding.
- **Design for informed pilots.** Favor information density, familiar terminology and efficient navigation. Make supporting detail available on demand.
- **Support exploration alongside monitoring.** Let pilots investigate their own questions even when no alert has fired.
- **Respect data coverage.** Show the period and observations behind a result. Allow for gaps in logging and long intervals between reviews.
- **Share one data model.** Use telemetry CSVs alone, preserve the raw samples and treat all sensors consistently. Give aircraft, flights and sensors stable identities.
- **Give each task one home.** The Library owns flight identification and inspection, Fleet Management owns setup, and Trends owns analysis.
- **Minimize administrative overhead.** Apply sensible defaults, reuse decisions and keep deliberate configuration easy to change.
- **Keep logbooks export-only.** Choose columns per aircraft and export to Excel, Google Sheets or Markdown.

[Phase plan](FLEET_PHASE_PLAN.md) · [Phase 0 scenarios](PHASE_0_SCENARIOS.md)
