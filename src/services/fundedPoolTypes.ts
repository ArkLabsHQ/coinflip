export type PoolOutpoint = { txid: string; vout: number }

export interface FundedPoolInputRenewalQuote {
  readonly id: string
  readonly expiresAt: number
  readonly network: string
  readonly operatorUrl: string
  readonly inputs: readonly {
    readonly outpoint: Readonly<PoolOutpoint>
    readonly valueSats: string
    readonly expiresAt: number | null
    readonly assets: readonly { readonly assetId: string; readonly amount: string }[]
  }[]
  readonly inputTotalSats: string
  readonly estimatedFeeSats: string
  readonly estimatedOutputSats: string
  readonly feeEstimateOnly: false
}

export interface FundedPoolInputRenewalDisplay {
  status: 'idle' | 'needed' | 'preparing' | 'renewing' | 'recovery'
  error: string | null
  intentId: string | null
}
