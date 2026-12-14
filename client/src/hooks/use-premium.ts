import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'

export interface CatalogSyncState {
  baseUrl: string
  appliedVersion: string | null
  appliedTier: string | null
  lastSyncMs: number | null
  lastError: string | null
}

export interface PremiumStatus {
  catalogUrl: string
  modelCount: number
  catalog: CatalogSyncState
}

export function usePremium() {
  return useQuery<PremiumStatus>({
    queryKey: ['premium'],
    queryFn: () => apiFetch('/api/premium'),
  })
}
