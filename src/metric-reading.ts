import type { MetricChoice, SampleTarget } from "./recording-metrics";
import { exactNumber } from "./telemetry-chart";

export function metricReading(choice: MetricChoice, inspect: (target: SampleTarget) => void): HTMLButtonElement {
  const { channel, bound, label, title } = choice;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "metric-reading";
  const source = document.createElement("span");
  const heading = document.createElement("strong");
  const description = title === label || title === "VFR" ? title : title.toLowerCase();
  heading.textContent = (bound === "min" ? "Lowest " : "Peak ") + description;
  source.append(heading);
  if (title !== label) {
    const sensor = document.createElement("small");
    sensor.textContent = label;
    source.append(sensor);
  }
  const value = document.createElement("span");
  button.append(source, value);
  if (!channel) {
    button.disabled = true;
    value.textContent = "Unavailable";
    return button;
  }

  const { value: reading, sourceRow } = channel[bound];
  const units = channel.unit ? " " + channel.unit : "";
  const number = document.createElement("strong");
  number.textContent = exactNumber(reading) + units;
  const row = document.createElement("small");
  row.textContent = "Row " + sourceRow;
  value.append(number, row);
  button.title = "Inspect " + label + " at source row " + sourceRow;
  button.dataset.metric = bound + ":" + label;
  button.addEventListener("click", () => inspect({ channelId: channel.channelId, sourceRow }));

  return button;
}
