/**
 * Dot-matrix numerals (5x7 grid), used for the big at-a-glance numbers. Purely visual: the real value is exposed to
 * screen readers and tests through aria-label / the sr-only text, so behaviour never depends on this drawing.
 */
const GLYPHS: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

export default function DotDigits({ value, size = 4, className = "" }: { value: string | number; size?: number; className?: string }) {
  const text = String(value);
  const chars = text.split("").filter((c) => GLYPHS[c] !== undefined);
  if (chars.length !== text.length) return <span className={className}>{text}</span>; // anything else: plain text
  const step = size * 1.5;
  const w = chars.length * 6 * step - step;
  const h = 7 * step - (step - size);
  return (
    <span className={`inline-flex ${className}`} role="img" aria-label={text}>
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
        {chars.map((c, ci) =>
          GLYPHS[c].flatMap((row, ri) =>
            row.split("").map((bit, bi) => (
              <circle
                key={`${ci}-${ri}-${bi}`}
                cx={ci * 6 * step + bi * step + size / 2}
                cy={ri * step + size / 2}
                r={size / 2}
                fill="currentColor"
                opacity={bit === "1" ? 1 : 0.1}
              />
            )),
          ),
        )}
      </svg>
    </span>
  );
}
