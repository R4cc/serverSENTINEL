import { createElement, type HTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { AppIcon } from "./FileTypeIcon";

export function FormRow({
  label,
  htmlFor,
  heading,
  headingId,
  help,
  description,
  action,
  className = "",
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  label: ReactNode;
  htmlFor?: string;
  heading?: "h3" | "h4";
  headingId?: string;
  help?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div {...props} className={`formRow ${heading ? "formRow--group" : ""} ${className}`.replace(/\s+/g, " ").trim()}>
      <div className="formRowLabel">
        <div className="formRowTitle">
          {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : createElement(heading ?? "span", { id: headingId }, label)}
          {help}
          {action}
        </div>
        {description && <p>{description}</p>}
      </div>
      <div className="formRowValue">{children}</div>
    </div>
  );
}

export function FormDisclosure({ title, description, className = "", children }: {
  title: string;
  description: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={`formDisclosure ${className}`.trim()}>
      <summary>
        <strong>{title}</strong>
        <span>{description}</span>
        <AppIcon name="chevronDown" />
      </summary>
      <div className="formDisclosureBody">{children}</div>
    </details>
  );
}

export function UnitInput({ unit, ...props }: InputHTMLAttributes<HTMLInputElement> & { unit: string }) {
  return (
    <span className="unitInput">
      <input type="number" inputMode="numeric" {...props} />
      <span aria-hidden="true">{unit}</span>
    </span>
  );
}

export function StepProgress({ steps, activeStep, label }: { steps: readonly string[]; activeStep: number; label: string }) {
  return (
    <ol className="stepProgress" aria-label={label}>
      {steps.map((title, index) => {
        const state = index + 1 < activeStep ? "completed" : index + 1 === activeStep ? "active" : "";
        return (
          <li key={title} className={`stepProgressItem ${state}`.trim()} aria-current={state === "active" ? "step" : undefined}>
            <span aria-hidden="true">{state === "completed" ? <AppIcon name="check" /> : index + 1}</span>
            <strong>{title}</strong>
            <span className="srOnly">{state === "active" ? "Current step" : state === "completed" ? "Completed" : "Not started"}</span>
          </li>
        );
      })}
    </ol>
  );
}
