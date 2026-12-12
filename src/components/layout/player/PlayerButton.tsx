import { forwardRef } from "react";

/* Every round control in the player bar.

   These are pressed tens to hundreds of times a day, so the motion budget is
   small: colour on hover, a 0.96 squash on the press (on pointer-down, from
   .btn-icon), and nothing else. The hover lift and bouncy springs they had
   made a skip feel like a performance. All CSS, so it costs no main-thread
   work and a press retargets cleanly mid-flight.

   `on` marks a mode that is set (shuffle, repeat, lyrics open): a tinted plate
   behind the glyph, the way the Music app marks an active shuffle. The plate
   is a shape as well as a colour, so the state doesn't rest on hue alone. */
type Props = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title"> & {
  on?: boolean;
  // diameter in px
  size?: number;
  // a toggle (shuffle, repeat, lyrics): exposes on/off to assistive tech
  toggle?: boolean;
  // the play button: bigger glyph, brighter at rest
  primary?: boolean;
  label: string;
};

export const PlayerButton = forwardRef<HTMLButtonElement, Props>(function PlayerButton(
  { on, size = 36, toggle, primary, label, className, style, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      aria-pressed={toggle ? Boolean(on) : undefined}
      disabled={disabled}
      className={["btn-icon pb-btn", className].filter(Boolean).join(" ")}
      data-on={on || undefined}
      data-primary={primary || undefined}
      style={{ width: size, height: size, borderRadius: "50%", position: "relative", ...style }}
      {...rest}
    >
      {children}
    </button>
  );
});
