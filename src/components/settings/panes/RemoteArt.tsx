import { cn } from "../../../lib/cn";

/** The same three pictures on a computer, a tablet and a phone. Grey while
 *  off, in colour while on. */
export function RemoteArt({ on, className }: { on: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 240 128" aria-hidden className={cn("overflow-visible", className)}>
      <defs>
        <clipPath id="remote-pic">
          <rect width="40" height="30" rx="3" />
        </clipPath>
        <symbol id="remote-a" viewBox="0 0 40 30">
          <g clipPath="url(#remote-pic)">
            <rect width="40" height="30" fill="#FFD9B8" />
            <circle cx="27" cy="11" r="4.5" fill="#FF9B6A" />
            <path d="M0 21q9-9 18-3t22-4v16H0z" fill="#E2789B" />
            <path d="M0 26q12-6 22-2t18-3v9H0z" fill="#8F5BB5" />
          </g>
        </symbol>
        <symbol id="remote-b" viewBox="0 0 40 30">
          <g clipPath="url(#remote-pic)">
            <rect width="40" height="30" fill="#CFE6FF" />
            <path d="M-2 27 12 9l9 11 6-6 15 16z" fill="#5C83E8" />
            <path d="m12 9-4.5 5.8 3 1.7 2-1.5 2.5 1.8L16 14z" fill="#fff" />
          </g>
        </symbol>
        <symbol id="remote-c" viewBox="0 0 40 30">
          <g clipPath="url(#remote-pic)">
            <rect width="40" height="30" fill="#C9F0E2" />
            <path d="M0 18q10 4 20 0t20 0v12H0z" fill="#3FB79A" />
            <path d="M0 24q10 4 20 0t20 0v6H0z" fill="#1F8C86" />
          </g>
        </symbol>
      </defs>

      {/* computer */}
      <g>
        <rect x="23.5" y="8.5" width="142" height="94" rx="8" className="fill-app-panel stroke-app-border" />
        <path d="M8 103h173v2.5a6 6 0 0 1-6 6H14a6 6 0 0 1-6-6z" className="fill-app-border" />
        <g className={cn("transition-[filter,opacity] duration-slow", !on && "opacity-40 grayscale")}>
          <use href="#remote-a" x="32" y="17" width="60" height="45" />
          <use href="#remote-b" x="96" y="17" width="60" height="45" />
          <use href="#remote-c" x="32" y="66" width="38" height="28.5" />
          <use href="#remote-a" x="74" y="66" width="38" height="28.5" />
        </g>
      </g>

      {/* tablet */}
      <g>
        <rect x="118.5" y="42.5" width="62" height="80" rx="8" className="fill-app-panel stroke-app-border" strokeWidth="1.5" />
        <g className={cn("transition-[filter,opacity] duration-slow delay-75", !on && "opacity-40 grayscale")}>
          <use href="#remote-b" x="124" y="49" width="51" height="38.25" />
          <use href="#remote-c" x="124" y="90.5" width="24" height="18" />
          <use href="#remote-a" x="151" y="90.5" width="24" height="18" />
        </g>
        <path d="M142 116.5h15" className="stroke-app-border" strokeWidth="2" strokeLinecap="round" />
      </g>

      {/* phone */}
      <g>
        <rect x="190.5" y="58.5" width="36" height="64" rx="8" className="fill-app-panel stroke-app-border" strokeWidth="1.5" />
        <g className={cn("transition-[filter,opacity] duration-slow delay-150", !on && "opacity-40 grayscale")}>
          <use href="#remote-a" x="194.5" y="66" width="28" height="21" />
          <use href="#remote-c" x="194.5" y="90" width="28" height="21" />
        </g>
        <path d="M203.5 117h10" className="stroke-app-border" strokeWidth="2" strokeLinecap="round" />
      </g>
    </svg>
  );
}
