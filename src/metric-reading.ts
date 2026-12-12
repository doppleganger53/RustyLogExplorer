import type { MetricChoice, SampleTarget } from "./recording-metrics";
import { channelScale } from "./display-units";

export function metricReading(choice: MetricChoice, inspect: (target: SampleTarget) => void): HTMLButtonElement {
  const { channel, bound, label, title } = choice;
  const scale = channel && channelScale(channel, Math.max(Math.abs(channel.min.value), Math.abs(channel.max.value)));
  const displayLabel = (scale?.label(label) ?? label) + (choice.qualifier ?? "");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "metric-reading";
  const source = document.createElement("span");
  const heading = document.createElement("strong");
  const description = title === label ? displayLabel : title === "VFR" ? title : title.toLowerCase();
  heading.textContent = (bound === "min" ? "Lowest " : "Peak ") + description;
  source.append(heading);
  if (title !== label) {
    const sensor = document.createElement("small");
    sensor.textContent = displayLabel;
    sensor.title = label;
    source.append(sensor);
  }
  const value = document.createElement("span");
  button.append(source, value);
  if (!channel || !scale) {
    button.disabled = true;
    value.textContent = "Unavailable";
    return button;
  }

  const { value: reading, sourceRow } = channel[bound];
  const units = scale.unit ? " " + scale.unit : "";
  const number = document.createElement("strong");
  number.textContent = scale.format(reading) + units;
  const row = document.createElement("small");
  row.textContent = "Row " + sourceRow;
  value.append(number, row);
  button.title = "Inspect " + displayLabel + " at source row " + sourceRow;
  button.dataset.metric = bound + ":" + label;
  button.addEventListener("click", () => inspect({ channelId: channel.channelId, sourceRow }));

  return button;
}
