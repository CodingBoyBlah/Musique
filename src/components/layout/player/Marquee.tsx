import { useEffect, useRef, useState } from "react";

/* One line of now-playing text that ellipsises at rest and, while `active`
   (the pointer is over the block), scrolls to show the rest of a name too
   long to fit. Linear, as constant motion should be, with a pause at each end
   and a reading pace set by how far it travels. Only hover starts it: a bar
   that moved on its own would pull the eye off the page. Reduced motion keeps
   the ellipsis. */
export function Marquee({
  active, className, children,
}: {
  active: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const outer = useRef<HTMLParagraphElement>(null);
  const [shift, setShift] = useState(0);

  useEffect(() => {
    if (!active) { setShift(0); return; }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    // measured on the clipping <p>: its scrollWidth includes what overflows
    const o = outer.current;
    if (!o) return;
    const over = o.scrollWidth - o.clientWidth;
    setShift(over > 2 ? over : 0);
  }, [active, children]);

  const running = shift > 0;
  return (
    <p
      ref={outer}
      className={[className, "pb-line", running ? "pb-marquee" : ""].filter(Boolean).join(" ")}
      data-running={running || undefined}
    >
      <span
        className={running ? "pb-marquee-run" : undefined}
        style={
          running
            ? ({
                ["--shift" as string]: `${-shift}px`,
                // ~35px/s, and never quicker than 3s end to end
                ["--dur" as string]: `${Math.max(3, shift / 35 + 1.6).toFixed(2)}s`,
              } as React.CSSProperties)
            : undefined
        }
      >
        {children}
      </span>
    </p>
  );
}
