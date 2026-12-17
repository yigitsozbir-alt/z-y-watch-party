import { HeartIcon } from "./icons";

export function Wordmark({ size = "lg" }: { size?: "sm" | "lg" }) {
  const cls =
    size === "lg"
      ? "text-[5.5rem] leading-none sm:text-[7rem]"
      : "text-[1.65rem] leading-none";
  return (
    <span className={`font-display font-semibold tracking-tight text-ivory ${cls}`} aria-label="Z&Y">
      <span aria-hidden>Z</span>
      <span aria-hidden className="zy-heartbeat mx-[0.04em] font-medium italic text-wine-400">
        &amp;
      </span>
      <span aria-hidden>Y</span>
    </span>
  );
}

const HEARTS = [
  { left: "8%", size: 14, dur: 19, delay: -3, dx: 30, rot: 18, o: 0.14 },
  { left: "22%", size: 9, dur: 23, delay: -12, dx: -20, rot: -10, o: 0.1 },
  { left: "37%", size: 18, dur: 26, delay: -7, dx: 24, rot: 14, o: 0.08 },
  { left: "55%", size: 11, dur: 21, delay: -16, dx: -32, rot: -16, o: 0.12 },
  { left: "68%", size: 15, dur: 24, delay: -1, dx: 18, rot: 9, o: 0.1 },
  { left: "81%", size: 8, dur: 18, delay: -9, dx: -14, rot: -8, o: 0.14 },
  { left: "92%", size: 12, dur: 27, delay: -20, dx: -26, rot: 12, o: 0.09 },
];

/** Slow, sparse hearts drifting upwards. Purely decorative; hidden for reduced motion. */
export function FloatingHearts() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {HEARTS.map((h, i) => (
        <span
          key={i}
          className="zy-float-heart text-wine-400"
          style={
            {
              left: h.left,
              "--dur": `${h.dur}s`,
              "--delay": `${h.delay}s`,
              "--dx": `${h.dx}px`,
              "--rot": `${h.rot}deg`,
              "--o": h.o,
            } as React.CSSProperties
          }
        >
          <HeartIcon filled width={h.size} height={h.size} />
        </span>
      ))}
    </div>
  );
}
