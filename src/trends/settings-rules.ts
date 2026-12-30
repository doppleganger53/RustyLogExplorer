import { groups } from "./api";
import type { ControlContext, Critical, Direction, Patch, Role, Sensor, TrendSnapshot } from "./api";
import { criticalLimit, diffPatch, limitText, periodBound, readLimit, ruleScale } from "./forms";
import type { Setting } from "./forms";
import { box, button, channelName, field, flightName, input, node, numberValue, row, select, sensorName } from "./settings-fields";
import type { ReadEdit } from "./settings-fields";

const names: Record<Role, string> = {
  receiverVfr: "Receiver VFR", pathVfr: "Individual VFR", rssi: "RSSI", cellSpread: "Cell spread",
  weakestCell: "Weakest cell", cellVoltage: "Cell voltage", packVoltage: "Pack voltage", fuel: "Fuel remaining",
  rail: "Rail voltage", railDifference: "Rail difference", receiverCurrent: "Receiver current",
  servoCurrent: "Servo current", servoTemperature: "Servo temperature", servoVoltage: "Servo voltage",
  smokeCurrent: "Smoke pump current", smokeTemperature: "Smoke pump temperature", electricCurrent: "Electric current",
  rpm: "Rotating speed", escTemperature: "ESC temperature", cylinderTemperature: "Cylinder temperature",
  exhaustTemperature: "Exhaust temperature", turbineEgt: "Turbine EGT", calculated: "Pilot calculation", unmapped: "Unmapped",
};

const confirmation: Partial<Record<Role, string>> = {
  pathVfr: "Verify the active path and its radio protocol. For generic VFR confirm a single active path.",
  packVoltage: "Verify the pack configuration and measured load.",
  weakestCell: "Verify pack configuration, measured load and conventional LiPo chemistry.",
  cellSpread: "Verify pack configuration, fresh synchronized cells and measured load.",
  fuel: "Verify a calibrated physical gauge measuring remaining fuel.",
  electricCurrent: "Verify the calibrated drive current source and demand signal.",
  escTemperature: "Verify the ESC installation, operating conditions and measured load.",
  rpm: "Verify shaft, gearing, pulse scale, governor mode and demand.",
  turbineEgt: "Identify this turbine and probe. Confirm their installation for this equipment period.",
};

const exposure: Partial<Record<Role, string>> = {
  receiverVfr: "Below", pathVfr: "Below", fuel: "Below", weakestCell: "Below",
  railDifference: "At or above", servoCurrent: "At or above", turbineEgt: "At or above", rail: "At or below",
};

function criticalForm(sensor: Sensor, saved: Critical | null, period: string, periodName: string) {
  const scale = ruleScale(sensor, false);
  const mismatch = saved && (saved.period !== period || saved.unit !== sensor.unit);
  const state = select("critical.enabled", [["", "Unset"], ["true", "Enabled"], ["false", "Disabled"]]);
  if (mismatch) state.add(new Option("Previous setup", "previous"));
  state.value = mismatch ? "previous" : saved ? String(saved.enabled) : "";
  const direction = select("critical.direction", [["below", "At or below"], ["above", "At or above"]],
    saved?.direction ?? sensor.rule.direction);
  const threshold = input("critical.threshold", saved && !mismatch ? limitText(saved.threshold, scale) : "", "number");
  if (sensor.unit === "%") { threshold.min = "0"; threshold.max = "100"; }
  const seconds = input("critical.seconds", saved && !mismatch ? String(saved.seconds) : "", "number");
  seconds.min = "0.001";
  seconds.max = "86400";
  const hardware = input("critical.hardware", mismatch ? "" : saved?.hardware);
  hardware.placeholder = "Installed part or model";
  const source = select("critical.provenance", [["pilot", "Pilot override"], ["manufacturer", "Manufacturer documentation"]],
    mismatch ? "pilot" : saved?.provenance ?? "pilot");
  const note = input("critical.note", mismatch ? "" : saved?.note);
  const noteField = field("", note);
  const editor = node("div", "", "tc-stack");
  editor.append(row(field("Condition", direction), field("Limit (" + scale.unit + ")", threshold)),
    row(field("Continuous seconds", seconds), field("Hardware", hardware)), field("Provenance", source), noteField,
    node("p", "Applies only to this sensor · " + periodName));
  function refresh() {
    editor.hidden = state.value === "" || state.value === "previous";
    noteField.replaceChildren(source.value === "manufacturer" ? "Manufacturer reference (required)" : "Note (optional)", note);
  }
  state.oninput = source.oninput = refresh;
  refresh();
  const section = box("Critical limit", field("Hardware limit", state));
  if (mismatch) section.append(node("p", "The previous limit does not match this setup. Enter a new limit to enable checks."));
  section.append(editor);
  function read(): Critical | null {
    if (!state.value) return null;
    if (state.value === "previous") return saved;
    const value = numberValue(threshold, "Critical limit", true)!;
    const duration = numberValue(seconds, "Critical exposure", true)!;
    return criticalLimit(sensor, { enabled: state.value === "true", threshold: readLimit(value, saved?.threshold ?? null, scale),
      direction: direction.value as Direction, seconds: duration,
      hardware: hardware.value, provenance: source.value, note: note.value });
  }
  return { section, read };
}

type Values = Partial<Omit<Patch, "reset">>;
type Editor = { sensor: Sensor; title: string; form: HTMLElement; values(): Values; refresh(): void };

function editor(snapshot: TrendSnapshot, sensor: Sensor, scopeId: string, drafts: Map<string, Editor>, reset = false): Editor {
  const { role, rule } = sensor;
  const local = scopeId === sensor.id;
  const fleet = scopeId === sensor.fleetScope;
  const title = local ? sensorName(sensor) : (fleet ? "Fleet" : sensor.aircraft) + " · " + names[role];
  const original = reset ? undefined : snapshot.settings.overrides[scopeId];
  const form = node("div", "", "tc-stack");
  const reads: ((draft: Values) => void)[] = [];
  const hints: (() => void)[] = [];
  const period = sensor.points.at(-1)?.period ?? "initial";
  const changed = local && periodBound(sensor) && original?.eventPeriod && original.eventPeriod !== period;
  const turbine = role === "turbineEgt";
  const saved = changed ? { ...original, installation: null, confirmed: null, eventPeriod: null,
    ...(turbine ? { eventEnabled: null, eventThreshold: null, eventSeconds: null } : {}) } : original;
  const periodName = period === "initial" ? "Original setup" :
    "Since " + flightName(snapshot.fleet.flights.find(f => f.id === period));
  const defaults = snapshot.defaults[role] ?? rule;

  function inherited(key: Setting) {
    const parents: [string, string][] = [];
    if (local) parents.push([sensor.aircraftScope, "Aircraft"]);
    if (!fleet) parents.push([sensor.fleetScope, "Fleet"]);
    for (const [id, label] of parents) {
      const draft = drafts.get(id);
      const value = draft ? draft.values()[key] : snapshot.settings.overrides[id]?.[key];
      if (value != null) return { value, label };
    }
    const pilot = snapshot.settings.assignments[sensor.id]?.defaults?.[key];
    return pilot != null ? { value: pilot, label: "Pilot" } : { value: defaults[key], label: "Shared" };
  }
  function toggle(key: "enabled" | "drift" | "eventEnabled" | "confirmed", label: string, on = "On", off = "Off") {
    const selectBox = select(key, [["", "Inherit"], ["true", on], ["false", off]], String(saved?.[key] ?? ""));
    hints.push(() => {
      const parent = inherited(key);
      selectBox.options[0].text = parent.label + " · " + (parent.value ? on : off);
    });
    reads.push(values => { values[key] = selectBox.value === "" ? null : selectBox.value === "true"; });
    return field(label, selectBox);
  }
  const units = ruleScale(sensor, true);
  function amount(key: "absolute" | "fraction" | "minimumScale" | "minimumDuration" | "eventSeconds" | "eventThreshold",
    label: string, scale = { unit: "", factor: 1, offset: 0 }, maximum?: number) {
    const current = saved?.[key] ?? null;
    const control = input(key, current == null ? "" : limitText(current, scale), "number");
    control.min = key === "eventSeconds" ? "0.001" : "0";
    if (maximum != null) control.max = String(maximum);
    hints.push(() => {
      const parent = inherited(key);
      control.placeholder = typeof parent.value === "number" ? parent.label + " · " + limitText(parent.value, scale) : "Unset";
    });
    reads.push(values => {
      const value = numberValue(control, label);
      values[key] = value == null ? null : readLimit(value, current, scale);
    });
    return field(label, control);
  }
  if (rule.trend) {
    const trend = box(names[role] + " · " + rule.window + " s",
      node("p", rule.consecutive ? "Watch after two consecutive hits." : "Watch at 2 of 5 flights. Investigate at 3 of 5."),
      row(toggle("enabled", "Trend"), toggle("drift", "Drift")),
      amount("minimumDuration", "Minimum flight duration (s)", undefined, 86400));
    const absolute = amount("absolute", (rule.direction === "above" ? "Rise" : "Drop") + " (" + units.unit + ")",
      units, sensor.unit === "%" ? 100 : undefined);
    if (defaults.fraction > 0) trend.append(row(absolute, amount("fraction", "Relative change (%)", { unit: "%", factor: 100, offset: 0 })));
    else trend.append(absolute);
    if (role === "servoCurrent") trend.append(amount("minimumScale", "Minimum reference for percentage (A)"));
    trend.append(node("p", "Sensor resolution and normal variation can raise the effective margin."));
    form.append(trend);
  }
  if (changed) form.append(node("p", "The previous installation no longer applies. Confirm this setup before enabling it.", "tc-warn"));
  if (local && confirmation[role]) {
    const installation = input("installation", saved?.installation ?? "");
    reads.push(values => { values.installation = installation.value.trim() || null; });
    form.append(box("Installation", node("p", confirmation[role]),
      field("Setup description", installation), toggle("confirmed", "Applicability", "Confirmed", "Unconfirmed")));
  }
  if (exposure[role] && (!turbine || local)) {
    const scale = role === "rail" ? { unit: "%", factor: 1, offset: 0 } : ruleScale(sensor, false);
    const event = box(role === "pathVfr" ? "Consecutive exposure" : "Continuous event",
      toggle("eventEnabled", "Exposure rule"),
      row(amount("eventThreshold", exposure[role] + " (" + scale.unit + ")", scale, scale.unit === "%" ? 100 : undefined),
        amount("eventSeconds", "Seconds", undefined, 86400)));
    if (role === "rail") event.append(node("p", "Percentage of the rail median in the first 10 seconds."));
    if (role === "servoCurrent") event.append(node("p", "Requires a simultaneous dip of at least 0.50 V on this servo."));
    if (local && periodBound(sensor)) {
      event.append(node("p", "This installation only · " + periodName));
      reads.push(values => {
        if (turbine && values.eventEnabled && (!values.confirmed || values.eventSeconds == null || values.eventThreshold == null)) {
          throw new Error("Confirm the turbine, temperature and exposure.");
        }
        if (values.confirmed && !values.installation) throw new Error("Describe this installation.");
        values.eventPeriod = values.confirmed ? period : null;
        if (changed && !values.confirmed && !values.installation &&
            (!turbine || (values.eventEnabled == null && values.eventSeconds == null && values.eventThreshold == null))) {
          // Viewing expired settings must not stage their deletion.
          delete values.confirmed;
          delete values.installation;
          delete values.eventPeriod;
          if (turbine) {
            delete values.eventEnabled;
            delete values.eventSeconds;
            delete values.eventThreshold;
          }
        }
      });
    }
    form.append(event);
  }
  if (local && sensor.unit && !["unmapped", "calculated", "rssi", "servoVoltage"].includes(role)) {
    const critical = criticalForm(sensor, saved?.critical ?? null, period, periodName);
    reads.push(values => { values.critical = critical.read(); });
    form.append(critical.section);
  }
  if (!form.childElementCount) form.append(node("p", "Evidence only at this scope. Check the sensor rule for installation-specific options."));
  return {
    title, form, sensor,
    refresh: () => hints.forEach(refresh => refresh()),
    values: () => {
      const values: Values = {};
      for (const read of reads) read(values);
      return values;
    },
  };
}
export function rules(body: HTMLElement, { snapshot, sensor, kind }: ControlContext): ReadEdit {
  const all = snapshot.health.sensors.filter(s => s.role !== "unmapped" && s.role !== "calculated");
  const editable = (s: Sensor) => s.rule.trend || s.rule.eventThreshold != null && s.role !== "turbineEgt";
  const available = sensor ? all.filter(s => s.aircraft === sensor.aircraft) : all.filter(editable);
  if (!available.length) {
    body.append(node("p", "No mapped sensors. Assign calculated channels from Fleet matrix."));
    return () => null;
  }
  const scopes = select("scopeId", []);
  const metric = select("metric", []);
  const host = node("div");
  const drafts = new Map<string, Editor>();
  const pending = node("div", "", "tc-drafts");
  const help = node("p");
  const reset = button("Use inherited settings", () => show(current, scopes.value, true));
  reset.dataset.trendReset = "";
  const selector = row(field("Scope", scopes), field("Metric", metric));
  let current = sensor && available.includes(sensor) && (kind === "rule" || editable(sensor)) ? sensor :
    available.find(editable) ?? available[0];
  let choices: Sensor[];
  body.append(selector, help, pending, host, reset);

  function show(target: Sensor, id: string, clear = false) {
    current = target;
    const local = id === current.id;
    const fleet = id === current.fleetScope;
    scopes.replaceChildren(new Option("Fleet", current.fleetScope));
    if (sensor) {
      scopes.add(new Option("Aircraft", current.aircraftScope));
      scopes.add(new Option("Sensor", current.id));
    }
    scopes.value = id;
    choices = local ? available : [...new Map(available.map(s => [s.role, s])).values()];
    metric.replaceChildren();
    for (const item of choices) {
      const selected = local ? item.id === current.id : item.role === current.role;
      metric.add(new Option(local ? channelName(item) : groups[item.group] + " · " + names[item.role],
        item.id, false, selected));
    }
    help.textContent = (fleet ? "Fleet defaults apply to matching sensors on all aircraft." :
      local ? "Changes affect only " + sensorName(current) + "." :
        "Applies to matching sensors on " + current.aircraft + ".") + " Leave a field blank to inherit its value.";
    let draft = drafts.get(id);
    if (!draft || clear) {
      draft = editor(snapshot, current, id, drafts, clear);
      drafts.set(id, draft);
    }
    // Keep each actual input element, including the browser's invalid number text.
    host.replaceChildren(draft.form);
    if (clear) body.dispatchEvent(new Event("input", { bubbles: true }));
  }
  scopes.oninput = () => show(current, scopes.value);
  metric.oninput = () => {
    const target = choices[metric.selectedIndex];
    show(target, scopes.value === current.id ? target.id :
      scopes.value === current.aircraftScope ? target.aircraftScope : target.fleetScope);
  };
  show(current, !sensor ? current.fleetScope : kind === "rule" ? current.id : current.aircraftScope);

  return () => {
    const updates: { scopeId: string; patch: Patch }[] = [];
    pending.replaceChildren();
    let error = "";
    for (const [scopeId, draft] of drafts) {
      let invalid = false;
      try {
        const patch = diffPatch(snapshot.settings.overrides[scopeId], draft.values());
        if (!patch) continue;
        updates.push({ scopeId, patch });
      } catch (cause) {
        invalid = true;
        if (!error) error = draft.title + " · " + (cause instanceof Error ? cause.message : String(cause));
      }
      const jump = button((invalid ? "Fix · " : "Edited · ") + draft.title, () => {
        show(draft.sensor, scopeId);
        body.dispatchEvent(new Event("input", { bubbles: true }));
        metric.focus();
      });
      if (invalid) jump.classList.add("tc-error");
      pending.append(jump);
    }
    if (error) throw new Error(error);
    drafts.get(scopes.value)?.refresh();
    if (!updates.length) return null;
    return updates.length === 1 ? { kind: "configure", ...updates[0] } : { kind: "configureMany", updates };
  };
}
