import type { PublishPlatform } from "@contracts/publish";

export function PlatformMark({
  platform,
  className = "size-5 shrink-0",
  background,
}: {
  platform: PublishPlatform;
  className?: string;
  background?: string;
}) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      {platform === "instagram" ? (
        <>
          <rect x="1" y="1" width="22" height="22" rx="6" fill={background ?? "#d62c79"} />
          <g stroke="white" fill="none" strokeWidth="1.7">
            <rect x="4.6" y="4.6" width="14.8" height="14.8" rx="4.2" />
            <circle cx="12" cy="12" r="3.6" />
          </g>
          <circle cx="16.7" cy="7.5" r="1" fill="white" />
        </>
      ) : platform === "facebook" ? (
        <>
          <circle cx="12" cy="12" r="11" fill={background ?? "#1769e8"} />
          <path
            fill="white"
            d="M14 23v-8.5h3l.5-3.4H14V9c0-1.2.4-1.8 1.9-1.8h1.8V4.3C17 4.1 16 4 15 4c-3.2 0-4.8 1.9-4.8 5v2.1h-3v3.4h3V23Z"
          />
        </>
      ) : (
        <>
          <rect x=".5" y="4" width="23" height="16" rx="4.5" fill={background ?? "#ed1224"} />
          <path fill="white" d="M10 8v8l7-4Z" />
        </>
      )}
    </svg>
  );
}
