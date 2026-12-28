import React from 'react';

export function BrandMark({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true">
      <rect x="2" y="2" width="28" height="28" rx="8" stroke="currentColor" strokeWidth="1.75" />
      <path d="M11 10.5L22.5 16L11 21.5V10.5Z" fill="currentColor" />
      <path d="M15.5 9.5V22.5" stroke="#09090b" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function YouTubeIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="2.25" y="4.75" width="19.5" height="14.5" rx="4.25" stroke="currentColor" strokeWidth="1.7" />
      <path d="M10.2 9.1L15.4 12L10.2 14.9V9.1Z" fill="currentColor" />
    </svg>
  );
}

export function TikTokIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M14.2 3.5V15.4C14.2 17.5 12.5 19.2 10.4 19.2C8.3 19.2 6.6 17.5 6.6 15.4C6.6 13.3 8.3 11.6 10.4 11.6C10.9 11.6 11.4 11.7 11.8 11.9"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.2 3.5C14.6 6.2 16.6 8.3 19.3 8.6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
