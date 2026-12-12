import type { WalletBalance, Activity } from '@arkade-os/sdk'

export interface ArkServerInfo {
  pubkey: string
  network: string
  dust: string
  unilateralExitDelay: string
  boardingExitDelay?: string
  sessionDuration?: string
}

export interface ArkState {
  server: string
  networkPreset: string
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  lastError: Error | null
  info: ArkServerInfo | null
  walletBalance: WalletBalance | null
  /** Whether the SDK has completed a real wallet sync. */
  balanceSynced: boolean
  arkAddress: string | null
  boardingAddress: string | null
  activityHistory: Activity[]
  activityStatus: 'idle' | 'loading' | 'ready' | 'error'
}
