export function channelUnit(channel: string): string {
  const label = channel.trimEnd().replace(/\.[1-9][0-9]*$/, "").trimEnd();
  const parts = label.match(/^(.*?)(?:\(([^()]*)\)|\[([^\[\]]*)\])$/);
  return parts?.[1].trim() ? (parts[2] ?? parts[3]).trim() : "";
}

export function powerCorrectionIssue(channel: string, reference: string): string | undefined {
  const signalUnit = channelUnit(channel).toLowerCase();
  if (signalUnit !== "db" && signalUnit !== "dbm") {
    return "Choose a source channel measured in dB or dBm for dB power correction.";
  }
  const referenceUnit = channelUnit(reference);
  if (referenceUnit !== "mW" && referenceUnit !== "W") {
    return "Choose a power reference measured in mW or W for dB power correction.";
  }
}
