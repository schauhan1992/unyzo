/** The Unyzo mark, matching the app: two overlapping rounded tiles in the brand gradient. */
export function BrandMark({ id, size = 28 }: { id: string; size?: number }) {
  const gradient = `unyzo-mark-${id}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#6d5efc" />
          <stop offset="1" stopColor="#13c2d9" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="20" height="20" rx="6" fill={`url(#${gradient})`} />
      <rect x="10" y="10" width="20" height="20" rx="6" fill={`url(#${gradient})`} opacity="0.55" />
      <path
        d="M8 8v5.5a4 4 0 0 0 8 0V8"
        fill="none"
        stroke="#fff"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
