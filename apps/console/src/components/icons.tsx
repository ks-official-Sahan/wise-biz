/**
 * The console's icon set: 24-unit line glyphs drawn in currentColor, so an icon takes its colour from the text it
 * labels. Hand-drawn here rather than a package: about two dozen glyphs, no runtime cost, nothing to license.
 * Icons are decoration next to a visible label, so they are always hidden from assistive tech.
 */
const PATHS = {
  home: ["M3 10.5 12 3l9 7.5", "M5 9.5V21h5v-6h4v6h5V9.5"],
  tag: ["M3 3h8l10 10-8 8L3 11V3Z", "M7.5 7.5h.01"],
  receipt: ["M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2V3Z", "M9 8h6", "M9 12h6", "M9 16h3"],
  chart: ["M4 20V4", "M4 20h16", "M8 16v-4", "M12 16V8", "M16 16v-6"],
  clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 7v5l3 2"],
  monitor: ["M3 4h18v12H3z", "M8 20h8", "M12 16v4"],
  palette: [
    "M12 21a9 9 0 1 1 9-9c0 2.5-2 4-4.5 4H15a2 2 0 0 0-1.5 3.3A1.6 1.6 0 0 1 12 21Z",
    "M7.5 11h.01",
    "M10 7h.01",
    "M14.5 7h.01",
  ],
  boxes: ["M3 13h8v8H3z", "M13 13h8v8h-8z", "M8 3h8v8H8z"],
  truck: [
    "M2 5h12v11H2z",
    "M14 9h4l4 4v3h-8",
    "M6 19.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z",
    "M17 19.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z",
  ],
  clipboard: ["M8 4h8v3H8z", "M8 5.5H5V21h14V5.5h-3", "M9 12h6", "M9 16h4"],
  lifebuoy: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "m5.6 5.6 3.6 3.6",
    "m14.8 14.8 3.6 3.6",
    "m18.4 5.6-3.6 3.6",
    "m9.2 14.8-3.6 3.6",
  ],
  transfer: ["M4 8h14", "m14 4 4 4-4 4", "M20 16H6", "m10 12-4 4 4 4"],
  checklist: [
    "M10 6h11",
    "M10 12h11",
    "M10 18h11",
    "m3 6 1.5 1.5L7 5",
    "m3 12 1.5 1.5L7 11",
    "M3 18h4",
  ],
  alert: ["M12 3 2 20h20L12 3Z", "M12 10v4", "M12 17h.01"],
  hourglass: [
    "M6 3h12",
    "M6 21h12",
    "M7 3c0 5 10 5 10 9s-10 4-10 9",
    "M17 3c0 5-10 5-10 9s10 4 10 9",
  ],
  percent: [
    "M19 5 5 19",
    "M7 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
    "M17 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  ],
  users: [
    "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1",
    "M16 3.5a4 4 0 0 1 0 7",
    "M19 14.5a6 6 0 0 1 3 5.5v1",
  ],
  star: ["m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"],
  user: ["M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M4 21v-1a7 7 0 0 1 7-7h2a7 7 0 0 1 7 7v1"],
  shield: ["M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z", "m9 12 2 2 4-4"],
  approve: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "m8 12 3 3 5-6"],
  scroll: ["M6 3h12v18H6z", "M9 7h6", "M9 11h6", "M9 15h4"],
  gear: [
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    "M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z",
  ],
  search: ["M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z", "m20 20-4-4"],
  grid: ["M4 4h6v6H4z", "M14 4h6v6h-6z", "M4 14h6v6H4z", "M14 14h6v6h-6z"],
  plus: ["M12 5v14", "M5 12h14"],
  userPlus: [
    "M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M3 21v-1a7 7 0 0 1 11-5.7",
    "M19 14v6",
    "M16 17h6",
  ],
  store: [
    "M3 9 5 4h14l2 5",
    "M3 9h18v2a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0V9Z",
    "M5 13v8h14v-8",
  ],
  upload: ["M12 15V4", "m7 9 5-5 5 5", "M4 15v5h16v-5"],
  download: ["M12 4v11", "m7 10 5 5 5-5", "M4 15v5h16v-5"],
  inbox: ["M3 13h5l1.5 3h5l1.5-3h5", "M5 5h14l2 8v6H3v-6l2-8Z"],
  printer: ["M7 9V3h10v6", "M7 17H4v-8h16v8h-3", "M7 14h10v7H7z"],
  logout: ["M15 4h4v16h-4", "M10 17l5-5-5-5", "M15 12H3"],
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  size = 20,
  className,
}: {
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string | undefined;
}) {
  return (
    <svg
      aria-hidden
      focusable="false"
      className={className}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
