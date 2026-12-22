const PATHS = {
  meetings:
    "M4 3h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2ZM8 17h8l5 4V10a2 2 0 0 0-2-2",
  globe: "M2 12h20M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 2c-5 5-5 15 0 20 5-5 5-15 0-20Z",
  home: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 17.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 0 0-7 0Z",
  chat: "M21 12a8 8 0 0 1-11.8 7L4 20l1-4.6A8 8 0 1 1 21 12Z",
  palette:
    "M12 3a9 9 0 0 0 0 18c1.7 0 2-1.3 1.2-2.2-.9-1-.2-2.8 1.3-2.8H17a4 4 0 0 0 4-4c0-5-4-9-9-9ZM8 11h.01M12 7.5h.01M16 10h.01",
  pen: "M4 20h4L19 9l-4-4L4 16v4Z",
  plus: "M12 5v14M5 12h14",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2",
  diff: "M8 4v8M4 8h8M12 18h8M5 20L19 4",
  x: "M6 6l12 12M18 6L6 18",
  warn: "M12 3l9 16H3L12 3ZM12 10v4M12 17v.5",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM17 14v6M14 17h6",
  branch:
    "M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM18 9a9 9 0 0 1-9 9",
  pin: "M9 4h6l-1 6 3 3H7l3-3-1-6ZM12 13v7",
  archive: "M3 5h18v4H3zM5 9v10h14V9M10 13h4",
  open: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3",
  right: "M9 6l6 6-6 6",
  up: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  left: "M15 6l-6 6 6 6",
  down: "M6 9l6 6 6-6",
  undo: "M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14h-2",
  refresh: "M20 12a8 8 0 1 1-2.3-5.7M20 3v5h-5",
  terminal: "M4 5h16v14H4zM7 9l3 3-3 3M12 15h5",
  search: "M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM14.5 14.5 20 20",
  eye: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Zm10 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
  camera: "M4 7h4l2-2h4l2 2h4v12H4zM12 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z",
  chart: "M4 20V11M10 20V4M16 20v-7M21 20H3",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z",
  sidebar: "M3 4h18v16H3zM9 4v16",
  sliders: "M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4",
  expand: "M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v3",
  collapse: "M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="ic"
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ width: size, height: size }}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
