import { motion } from "framer-motion";
import { RotateCcw } from "@/lib/icons";
import { Tooltip } from "../../components/ui/Tooltip";
import { SegmentedControl } from "../../components/playground/PlaygroundControls";
import { type ConnectionStatus } from "../../store/credentials.store";
import { PRESS_TRANSITION, REFLOW_SPRING } from "../../lib/motion";

export const REFLOW = REFLOW_SPRING;

const STATUS_CONFIG: Record<ConnectionStatus, { dot: string; label: string }> =
  {
    unconfigured: { dot: "#34d399", label: "Built-in access" },
    configured: { dot: "#f5a623", label: "Custom app saved" },
    // in progress, not a failure: amber, pulsing, never the error red
    validating: { dot: "var(--color-warning)", label: "Checking…" },
    valid: { dot: "#34d399", label: "Connected" },
    invalid: { dot: "#ff453a", label: "Invalid credentials" },
  };

export function StatusBadge({ status }: { status: ConnectionStatus }) {
  const { dot, label } = STATUS_CONFIG[status];
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span
        className={status === "validating" ? "status-pulse" : undefined}
        style={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          background: dot,
          flexShrink: 0,
        }}
      />
      <span className="t-caption" role="status" style={{ fontSize: 12.5, color: "var(--color-text-dim)" }}>
        {label}
      </span>
    </div>
  );
}

export const inputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  boxSizing: "border-box",
  height: 42,
  borderRadius: 10,
  border: "1px solid var(--color-border)",
  background: "rgba(0,0,0,0.20)",
  color: "var(--color-text-hi)",
  fontSize: 14,
  padding: "0 14px",
  outline: "none",
  fontFamily: "inherit",
};

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      <label
        style={{ fontSize: 12.5, fontWeight: 600, color: "var(--color-text)" }}
      >
        {label}
      </label>
      <div style={{ display: "flex", gap: 8 }}>{children}</div>
      {hint && (
        <span className="t-caption" style={{ fontSize: 11.5, color: "var(--color-text-dim)" }}>
          {hint}
        </span>
      )}
    </div>
  );
}

export function PrimaryBtn({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="btn-primary"
      style={{ height: 40, padding: "0 22px", fontSize: 13.5 }}
    >
      {children}
    </button>
  );
}

export function GhostBtn({
  children,
  onClick,
  disabled,
  subtle,
  danger,
  autoFocus,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  subtle?: boolean;
  danger?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      autoFocus={autoFocus}
      className={danger ? "btn-danger" : subtle ? "btn-text ghost-subtle" : "btn-pill"}
      style={{
        height: 40,
        padding: "0 20px",
        borderRadius: 99,
        fontSize: 13.5,
        fontWeight: 600,
      }}
    >
      {children}
    </button>
  );
}

/* The revert-to-default button next to a slider. At the default there is
   nothing to revert, so it goes quiet and inert - no hover, no press - rather
   than pretending to act. */
export function RevertBtn({
  atDefault,
  onClick,
}: {
  atDefault: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      type="button"
      whileHover={atDefault ? undefined : { scale: 1.03 }}
      whileTap={atDefault ? undefined : { scale: 0.97 }}
      transition={PRESS_TRANSITION}
      onClick={() => { if (!atDefault) onClick(); }}
      aria-disabled={atDefault || undefined}
      aria-label="Revert to default"
      className="btn-icon"
      style={{
        width: 24,
        height: 24,
        borderRadius: 6,
        padding: 0,
        color: atDefault ? "rgba(255,255,255,0.22)" : undefined,
        opacity: 1,
      }}
    >
      <RotateCcw size={13} strokeWidth={2.2} />
    </motion.button>
  );
}

/* A slider with its value and a revert button: the one shape every ranged
   setting takes, so they line up from card to card. */
export function RangeControl({
  label,
  value,
  min,
  max,
  step,
  display,
  defaultValue,
  defaultLabel,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** The value as shown beside the slider. */
  display: string;
  defaultValue: number;
  /** The default as shown in the revert tooltip. */
  defaultLabel: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const clamped = Math.min(max, Math.max(min, value));
  const fill = Math.round(((clamped - min) / (max - min)) * 100);
  const atDefault = Math.abs(value - defaultValue) < step / 2;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        width: 280,
        maxWidth: "100%",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <input
        className="vol"
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamped}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={label}
        aria-valuetext={display}
        style={{ flex: 1, minWidth: 0, ["--vol" as string]: `${fill}%` } as React.CSSProperties}
      />
      <span
        className="tnum"
        style={{ minWidth: 48, textAlign: "right", fontSize: 12.5, fontWeight: 600, color: "var(--color-text-hi)" }}
      >
        {display}
      </span>
      <Tooltip label={atDefault ? `Already at the default (${defaultLabel})` : `Revert to default (${defaultLabel})`} side="top">
        <RevertBtn atDefault={atDefault || !!disabled} onClick={() => onChange(defaultValue)} />
      </Tooltip>
    </div>
  );
}

// general / visual controls

/* The one row every setting uses: label and hint on the left, the control on
   the right (below on narrow windows). `disabled` greys the text; the control
   gets its own `disabled` so it can't be operated. */
export function SettingRow({
  label,
  hint,
  control,
  disabled,
}: {
  label: string;
  hint?: string;
  control: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <div
      className="settings-row"
      data-disabled={disabled || undefined}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "10px 16px",
        width: "100%",
      }}
    >
      <div
        style={{
          flex: "1 1 200px",
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          gap: 3,
        }}
      >
        <span
          style={{
            fontSize: "1rem",
            fontWeight: 600,
            color: "var(--color-text-hi)",
          }}
        >
          {label}
        </span>
        {hint && (
          <span
            className="t-caption"
            style={{
              fontSize: 12,
              lineHeight: 1.5,
              color: "var(--color-text-dim)",
            }}
          >
            {hint}
          </span>
        )}
      </div>
      <div
        style={{
          flexShrink: 0,
          maxWidth: "100%",
          display: "flex",
          alignItems: "center",
        }}
      >
        {control}
      </div>
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  layoutId = "settings-segmented",
}: {
  value: T;
  options: {
    value: T;
    label: string;
    /** Renders greyed out and unselectable. */
    disabled?: boolean;
    /** Extra content after the label, e.g. an info icon saying why it's off. */
    info?: React.ReactNode;
  }[];
  onChange: (v: T) => void;
  layoutId?: string;
}) {
  const labelToValue = new Map(options.map((o) => [o.label, o.value]));
  const currentOption = options.find((o) => o.value === value);
  const currentLabel = currentOption ? currentOption.label : options[0]?.label || "";

  const disabled = options.filter((o) => o.disabled).map((o) => o.label);
  const adornments = Object.fromEntries(
    options.filter((o) => o.info).map((o) => [o.label, o.info]),
  );

  return (
    <SegmentedControl
      options={options.map((o) => o.label)}
      value={currentLabel}
      onChange={(label) => {
        const targetVal = labelToValue.get(label);
        if (targetVal !== undefined) onChange(targetVal);
      }}
      layoutId={layoutId}
      disabled={disabled.length ? disabled : undefined}
      adornments={Object.keys(adornments).length ? adornments : undefined}
    />
  );
}

/* A group of settings. `hint` and `action` put a description and one control
   (a switch that turns the whole group on, say) in the header itself. */
export function Card({
  title,
  hint,
  action,
  disabled,
  children,
}: {
  title: string;
  hint?: string;
  action?: React.ReactNode;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const heading = (
    <h2
      style={{
        margin: 0,
        fontSize: "1.143rem",
        fontWeight: 600,
        letterSpacing: "-0.014em",
        color: "var(--color-text-hi)",
      }}
    >
      {title}
    </h2>
  );
  return (
    <motion.section
      layout="position"
      transition={{ layout: REFLOW }}
      style={{
        borderRadius: 16,
        background: "var(--color-surface)",
        border: "1px solid var(--color-border)",
        padding: "clamp(16px, 2.5vw, 24px)",
        display: "flex",
        flexDirection: "column",
        gap: 18,
        width: "100%",
        boxSizing: "border-box",
      }}
    >
      {hint || action ? (
        <div
          className="settings-row"
          data-disabled={disabled || undefined}
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            {heading}
            {hint && (
              <span className="t-caption" style={{ fontSize: 12, lineHeight: 1.5, color: "var(--color-text-dim)" }}>
                {hint}
              </span>
            )}
          </div>
          {action && <div style={{ flexShrink: 0, display: "flex" }}>{action}</div>}
        </div>
      ) : (
        heading
      )}
      {children}
    </motion.section>
  );
}

export function Divider() {
  return <div style={{ height: 1, background: "var(--color-divider)" }} />;
}
