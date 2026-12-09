// Deterministic, synthetic flight data for packaged chart checks. Stream rows so
// generating the fixture does not require keeping a second copy in memory.
import { createWriteStream } from "node:fs";
import { once } from "node:events";

const [file, count = "13050"] = process.argv.slice(2);
const rows = Number(count);
if (!file || !Number.isSafeInteger(rows) || rows < 12005) {
  throw new Error("Usage: node tools/make-qa-log.mjs OUTPUT.csv [rows >= 12005]");
}

const out = createWriteStream(file, { flags: "wx" });
out.write("Time,Voltage(V),Current(A),RSSI(dB)\n");
for (let row = 0; row < rows; row++) {
  const voltage = row === 12001 ? "4.2" : row === 12002 ? "" : (16.5 + 0.1 * Math.sin(row / 24)).toFixed(3);
  const current = row === 12003 ? "130" : (10 + 5 * Math.cos(row / 32)).toFixed(3);
  const line = `${(row / 20).toFixed(2)},${voltage},${current},${75 + (row % 6)}\n`;
  if (!out.write(line)) await once(out, "drain");
}
out.end();
await once(out, "finish");
