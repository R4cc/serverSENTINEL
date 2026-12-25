function propertyEntry(rawLine: string) {
  const line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith("!")) return undefined;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === "\\") { index += 2; continue; }
    if (char === "=" || char === ":" || /\s/.test(char)) break;
    index += 1;
  }
  if (index >= line.length) return undefined;
  const key = line.slice(0, index);
  let rest = line.slice(index).replace(/^\s+/, "");
  if (rest.startsWith("=") || rest.startsWith(":")) rest = rest.slice(1);
  return { key, value: rest.trim() };
}

export function parseServerProperties(text?: string) {
  const values: Record<string, string> = {};
  for (const rawLine of (text ?? "").split(/\r?\n/)) {
    const entry = propertyEntry(rawLine);
    if (entry) values[entry.key] = entry.value;
  }
  return values;
}

export function serializeServerProperties(values: Record<string, string>) {
  return `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

/** Leave untouched lines exactly as they were. */
export function updateServerPropertiesText(text: string | undefined, updates: Record<string, string>) {
  const source = text ?? "";
  if (!source) return serializeServerProperties(updates);
  const remaining = new Map(Object.entries(updates));
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const updated: string[] = [];
  for (const line of lines) {
    const entry = propertyEntry(line);
    if (entry && Object.hasOwn(updates, entry.key)) {
      if (!remaining.has(entry.key)) continue;
      updated.push(`${entry.key}=${remaining.get(entry.key)}`);
      remaining.delete(entry.key);
      continue;
    }
    updated.push(line);
  }
  for (const [key, value] of remaining) updated.push(`${key}=${value}`);
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  return `${updated.join(newline)}${newline}`;
}
