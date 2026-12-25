import { useState, type CSSProperties } from "react";
import { memoryScaleTicks, type MemoryBounds } from "./serverSettingsHelpers";

export function MemoryRangeControl({
  bounds,
  minimumHeapGb,
  maximumHeapGb,
  onMinimumHeapChange,
  onMaximumHeapChange
}: {
  bounds: MemoryBounds;
  minimumHeapGb: number;
  maximumHeapGb: number;
  onMinimumHeapChange: (value: number) => void;
  onMaximumHeapChange: (value: number) => void;
}) {
  const span = Math.max(1, bounds.max - bounds.min);
  const minPercent = ((minimumHeapGb - bounds.min) / span) * 100;
  const maxPercent = ((maximumHeapGb - bounds.min) / span) * 100;
  const ticks = memoryScaleTicks(bounds.min, bounds.max);
  const sliderStyle = {
    "--xms-percent": `${minPercent}%`,
    "--xmx-percent": `${maxPercent}%`
  } as CSSProperties;

  return (
    <div className="memoryRangeControl" style={sliderStyle}>
      <div className="memoryRangeTrackWrap">
        <span className="memoryValueBubble xms">{minimumHeapGb} GB</span>
        <span className="memoryValueBubble xmx">{maximumHeapGb} GB</span>
        <div className="memoryRangeTrack" aria-hidden="true" />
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
      <div className="memoryTicks" aria-hidden="true">
        {ticks.map((tick) => (
          <span key={tick.value} style={{ "--tick-percent": `${tick.percent}%` } as CSSProperties}>{tick.value} GB</span>
        ))}
      </div>
    </div>
  );
}

export function MemoryNumberInput({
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
    <label className="memoryNumberField" htmlFor={id}>
      <span className="memoryNumberLabel">{label}</span>
      <span className="memoryNumberInputWrap">
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          value={draft ?? value}
          onChange={(event) => edit(event.target.value)}
          onBlur={finish}
        />
        <strong>GB</strong>
      </span>
    </label>
  );
}
