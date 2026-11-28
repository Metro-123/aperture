import type { ReactNode } from 'react'

type IconProps = { size?: number }

function Svg({ children, size = 18 }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

export function CursorIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M5 3.5 18.5 12l-6.2 1.4-3.4 5.8z" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function HandIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M8 12.5V6.2a1.6 1.6 0 0 1 3.2 0v5.3" />
      <path d="M11.2 11.5V4.8a1.6 1.6 0 0 1 3.2 0v6.2" />
      <path d="M14.4 11V7.4a1.6 1.6 0 0 1 3.2 0V15" />
      <path d="M17.6 10.2a1.6 1.6 0 0 1 3.2 0v4.4a6 6 0 0 1-6 6h-1.2a5.4 5.4 0 0 1-4.5-2.4l-3.5-5.4a1.7 1.7 0 0 1 2.7-2l1.7 2.2" />
    </Svg>
  )
}

export function SquareIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
    </Svg>
  )
}

export function CircleIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="8" />
    </Svg>
  )
}

export function TextIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M6 6h12M12 6v13M9.5 19h5" />
    </Svg>
  )
}

export function UndoIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M8.5 8 4 12.5 8.5 17" />
      <path d="M4 12.5h9.5A6.5 6.5 0 0 1 20 19" />
    </Svg>
  )
}

export function RedoIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="m15.5 8 4.5 4.5-4.5 4.5" />
      <path d="M20 12.5h-9.5A6.5 6.5 0 0 0 4 19" />
    </Svg>
  )
}

export function PlusIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  )
}

export function MinusIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M5 12h14" />
    </Svg>
  )
}

export function FitIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M9 4H4v5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </Svg>
  )
}

export function LinkIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M10 13.5a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 1 0-5.7-5.7l-1.2 1.2" />
      <path d="M14 10.5a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 1 0 5.7 5.7l1.2-1.2" />
    </Svg>
  )
}

export function ChevronDownIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />
    </Svg>
  )
}

export function TrashIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l.9 12.2h9.2L17.5 7M10 11v4.5M14 11v4.5" />
    </Svg>
  )
}

export function BringFrontIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M12 15V4M8.5 7.5 12 4l3.5 3.5" />
      <path d="M5 14.5v4A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-4" />
    </Svg>
  )
}

export function SendBackIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M12 4v11M8.5 11.5 12 15l3.5-3.5" />
      <path d="M5 14.5v4A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-4" />
    </Svg>
  )
}

export function CheckIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="m5 12.5 4.5 4.5L19 7" />
    </Svg>
  )
}

export function CopyIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
    </Svg>
  )
}

export function UsersIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
      <path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M17 13.4a5.5 5.5 0 0 1 3.5 5.1" />
    </Svg>
  )
}

export function SparkIcon({ size }: IconProps) {
  return (
    <Svg size={size}>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" />
    </Svg>
  )
}
