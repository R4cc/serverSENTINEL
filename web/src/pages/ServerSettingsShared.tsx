import { useState, type CSSProperties } from "react";
import { TriangleAlert } from "lucide-react";
import { UnitInput } from "../components/FormLayout";
import { FormField } from "../components/UiPrimitives";
import type { MemoryBounds } from "./serverSettingsHelpers";

export function MemoryFields({
  idPrefix,
  bounds,
  minimumHeapGb,
  maximumHeapGb,
  onMinimumHeapChange,
  onMaximumHeapChange
}: {
  idPrefix: string;
  bounds: MemoryBounds;
  minimumHeapGb: number;
  maximumHeapGb: number;
  onMinimumHeapChange: (value: number) => void;
  onMaximumHeapChange: (value: number) => void;
}) {
  const span = Math.max(1, bounds.max - bounds.min);
  const rangeStyle = {
    "--xms-percent": (minimumHeapGb - bounds.min) / span,
    "--xmx-percent": (maximumHeapGb - bounds.min) / span
  } as CSSProperties;
  const spareGb = bounds.max - maximumHeapGb;
  const tight = maximumHeapGb > bounds.max * 0.8;

  return (
    <div className="memoryFields">
      <div className="formFields">
        <MemoryNumberInput
          id={`${idPrefix}-minimum-heap`}
          label="Minimum heap (Xms)"
          value={minimumHeapGb}
          min={bounds.min}
          max={maximumHeapGb}
          onChange={onMinimumHeapChange}
        />
        <MemoryNumberInput
          id={`${idPrefix}-maximum-heap`}
          label="Maximum heap (Xmx)"
          value={maximumHeapGb}
          min={minimumHeapGb}
          max={bounds.max}
          onChange={onMaximumHeapChange}
        />
      </div>
      <div className="memoryRange" style={rangeStyle}>
        <div className="uiMeter memoryRangeTrack" aria-hidden="true" />
        <input
          aria-label="Minimum heap Xms"
          type="range"
          min={bounds.min}
          max={bounds.max}
          step="1"
          value={minimumHeapGb}
          onChange={(event) => onMinimumHeapChange(Number(event.target.value))}
          className="memoryRangeInput xms"
        />
        <input
          aria-label="Maximum heap Xmx"
          type="range"
          min={bounds.min}
          max={bounds.max}
          step="1"
          value={maximumHeapGb}
          onChange={(event) => onMaximumHeapChange(Number(event.target.value))}
          className="memoryRangeInput xmx"
        />
      </div>
      <p className={`formHint ${tight ? "formHint--warning" : ""}`.trim()}>
        {tight && <TriangleAlert aria-hidden="true" />}
        <span>
          Up to <strong>{maximumHeapGb} of {bounds.max} GB</strong>, leaving {spareGb} GB for the host and other servers.
          {tight && " The host may become unstable."}
        </span>
      </p>
    </div>
  );
}

function MemoryNumberInput({
  id,
  label,
  value,
  min,
  max,
  onChange
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  function edit(text: string) {
    setDraft(text);
    const next = Number(text);
    if (text && next >= min && next <= max) onChange(next);
  }

  function finish() {
    if (draft) onChange(Number(draft));
    setDraft(null);
  }

  return (
    <FormField label={label} htmlFor={id}>
      <UnitInput id={id} unit="GB" min={min} max={max} value={draft ?? value} onChange={(event) => edit(event.target.value)} onBlur={finish} />
    </FormField>
  );
}
