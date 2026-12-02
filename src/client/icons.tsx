export interface SvgIconProps {
  readonly className?: string
  readonly size?: number
}

export function WebViewGuideIcon({ className, size = 16 }: SvgIconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <rect x="1.5" y="2.5" width="13" height="11" rx="2.2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M1.5 5.5H14.5" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="3.8" cy="4" r="0.65" fill="currentColor" />
      <circle cx="5.9" cy="4" r="0.65" fill="currentColor" />
      <path
        d="M5.2 9.5C6.1 8.2 7.1 7.6 8 7.6C8.9 7.6 9.9 8.2 10.8 9.5C9.9 10.8 8.9 11.4 8 11.4C7.1 11.4 6.1 10.8 5.2 9.5Z"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="9.5" r="1.05" fill="currentColor" />
    </svg>
  )
}

export function RefreshIcon({ className, size = 14 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13.2 8A5.2 5.2 0 1 1 11.7 4.35M13.2 2.8V5.5H10.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function CopyIcon({ className, size = 14 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.6" stroke="currentColor" strokeWidth="1.25" />
      <path
        d="M10.8 5.2V3.9C10.8 3.12 10.18 2.5 9.4 2.5H3.9C3.12 2.5 2.5 3.12 2.5 3.9V9.4C2.5 10.18 3.12 10.8 3.9 10.8H5.2"
        stroke="currentColor"
        strokeWidth="1.25"
      />
    </svg>
  )
}

export function CheckIcon({ className, size = 14 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.4 8.3L6.5 11.4L12.8 4.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function ChevronIcon({ className, size = 14 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 6.2L8 9.8L11.5 6.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function ImportSyncIcon({ className, size = 12 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2.5V9.8M8 9.8L5.2 7.1M8 9.8L10.8 7.1M3 11.2V12.3C3 12.96 3.54 13.5 4.2 13.5H11.8C12.46 13.5 13 12.96 13 12.3V11.2"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function ExternalWindowIcon({ className, size = 12 }: SvgIconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2 6H14" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M8.5 8.5H11.5V11.5M11.3 8.7L7.2 12.2"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
