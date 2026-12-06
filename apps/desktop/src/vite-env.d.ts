/// <reference types="vite/client" />

// `@tabler/icons-react@3.44.0` declares `"types": "./dist/tabler-icons-react.d.ts"`
// which is missing from the published tarball. Provide typed declarations here
// (tracked `vite-env.d.ts`, since `apps/desktop/src/**/*.d.ts` is gitignored).
declare module '@tabler/icons-react' {
  import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from 'react'

  export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'stroke'> {
    size?: string | number
    stroke?: string | number
    title?: string
  }

  export type Icon = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>

  export const IconActivity: Icon
  export const IconAdjustmentsHorizontal: Icon
  export const IconAlertCircle: Icon
  export const IconAlertTriangle: Icon
  export const IconAppWindow: Icon
  export const IconArchive: Icon
  export const IconArchiveOff: Icon
  export const IconArrowUp: Icon
  export const IconArrowUpRight: Icon
  export const IconAt: Icon
  export const IconBell: Icon
  export const IconBolt: Icon
  export const IconBoltFilled: Icon
  export const IconBookmark: Icon
  export const IconBookmarkFilled: Icon
  export const IconBox: Icon
  export const IconBrain: Icon
  export const IconBug: Icon
  export const IconChartBar: Icon
  export const IconChartDots3: Icon
  export const IconCheck: Icon
  export const IconChevronDown: Icon
  export const IconChevronLeft: Icon
  export const IconChevronRight: Icon
  export const IconCircle: Icon
  export const IconCircleCheck: Icon
  export const IconCircleLetterA: Icon
  export const IconClipboard: Icon
  export const IconClock: Icon
  export const IconCloud: Icon
  export const IconCommand: Icon
  export const IconCopy: Icon
  export const IconCornerDownLeft: Icon
  export const IconCpu: Icon
  export const IconCreditCard: Icon
  export const IconDeviceDesktop: Icon
  export const IconDeviceDesktopAnalytics: Icon
  export const IconDeviceFloppy: Icon
  export const IconDots: Icon
  export const IconDotsVertical: Icon
  export const IconDownload: Icon
  export const IconEar: Icon
  export const IconEarOff: Icon
  export const IconEgg: Icon
  export const IconExternalLink: Icon
  export const IconEye: Icon
  export const IconEyeOff: Icon
  export const IconFileText: Icon
  export const IconFolderOpen: Icon
  export const IconGitBranch: Icon
  export const IconGitFork: Icon
  export const IconGlobe: Icon
  export const IconHash: Icon
  export const IconHelpCircle: Icon
  export const IconInfoCircle: Icon
  export const IconKey: Icon
  export const IconKeyboard: Icon
  export const IconLayersIntersect2: Icon
  export const IconLayoutAlignCenter: Icon
  export const IconLayoutAlignLeft: Icon
  export const IconLayoutAlignRight: Icon
  export const IconLayoutBottombar: Icon
  export const IconLayoutDashboard: Icon
  export const IconLayoutSidebar: Icon
  export const IconLink: Icon
  export const IconLoader2: Icon
  export const IconLock: Icon
  export const IconLogin: Icon
  export const IconMail: Icon
  export const IconMaximize: Icon
  export const IconMessage2: Icon
  export const IconMessageCircle: Icon
  export const IconMessageQuestion: Icon
  export const IconMicrophone: Icon
  export const IconMicrophoneOff: Icon
  export const IconMinimize: Icon
  export const IconMoodPlus: Icon
  export const IconMoon: Icon
  export const IconNotebook: Icon
  export const IconPackage: Icon
  export const IconPalette: Icon
  export const IconPaw: Icon
  export const IconPencil: Icon
  export const IconPhoto: Icon
  export const IconPin: Icon
  export const IconPlayerPause: Icon
  export const IconPlayerPlay: Icon
  export const IconPlayerStopFilled: Icon
  export const IconPlus: Icon
  export const IconRefresh: Icon
  export const IconSearch: Icon
  export const IconSend: Icon
  export const IconSettings: Icon
  export const IconSettings2: Icon
  export const IconSquare: Icon
  export const IconSteeringWheel: Icon
  export const IconSun: Icon
  export const IconTerminal2: Icon
  export const IconTool: Icon
  export const IconTrash: Icon
  export const IconUpload: Icon
  export const IconUsers: Icon
  export const IconVolume2: Icon
  export const IconVolumeOff: Icon
  export const IconWaveSine: Icon
  export const IconX: Icon
  export const IconZoomIn: Icon
  export const IconZoomOut: Icon
}
