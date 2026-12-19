export function NoesisMark({ size = 22, className = "noesis-mark" }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ display: "block", flexShrink: 0, fill: "var(--accent)", stroke: "none" }}
    >
      <path d="M1 20 7 4h4L5 20zm7-9 2-5 6 8-2 5zm5 9 6-16h4l-6 16z" />
    </svg>
  );
}
