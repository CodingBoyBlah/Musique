import { motion } from "framer-motion";
import { SPRING } from "../../lib/motion";

// the on/off switch used across settings and dialogs
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  /** Shown but not usable (with the reason given beside it). */
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="switch"
      style={{
        width: 44,
        height: 24,
        borderRadius: 99,
        border: "none",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.45 : 1,
        padding: 2,
        display: "flex",
        alignItems: "center",
        flexShrink: 0,
        justifyContent: checked ? "flex-end" : "flex-start",
        background: checked ? "var(--color-accent)" : "rgba(255, 255, 255, 0.12)",
        transition: "background 0.2s",
      }}
    >
      {/* critically damped: a toggle flip has no momentum to overshoot with */}
      <motion.div
        layout
        transition={{ ...SPRING, duration: 0.25 }}
        style={{
          width: 20,
          height: 20,
          borderRadius: 99,
          background: "#ffffff",
          boxShadow: "0 2px 5px rgba(0,0,0,0.3)",
        }}
      />
    </button>
  );
}
