import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { PageHeader } from '@/components/page-header'
import { CopyButton } from '@/components/copy-button'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { CardSkeleton } from '@/components/ui/skeleton'
import { usePremium } from '@/hooks/use-premium'
import { useI18n } from '@/i18n'

function fmtWhen(ms: number | null): string | null {
  if (!ms) return null
  return new Date(ms).toLocaleString()
}

export default function PremiumPage() {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, refetch } = usePremium()

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['premium'] })
    // A sync may have changed every model list (chat, embeddings, media,
    // search) and quirks, not just ['models'].
    for (const queryKey of [['models'], ['fallback'], ['embeddings'], ['media'], ['search-engines'], ['search-status']]) {
      queryClient.invalidateQueries({ queryKey })
    }
  }

  const syncNow = useMutation({
    mutationFn: () => apiFetch('/api/premium/sync', { method: 'POST' }),
    onSuccess: invalidate,
  })

  const syncButton = (
    <Button variant="outline" size="sm" onClick={() => syncNow.mutate()} disabled={syncNow.isPending}>
      <RefreshCw className={syncNow.isPending ? 'animate-spin' : ''} aria-hidden="true" />
      {syncNow.isPending ? t('premium.syncing') : t('premium.checkForUpdates')}
    </Button>
  )

  if (isLoading || (!data && !isError)) {
    return (
      <div>
        <PageHeader title={t('premium.title')} description={t('premium.description')} />
        <div className="space-y-6">
          <CardSkeleton />
          <CardSkeleton />
        </div>
      </div>
    )
  }

  if (!data) {
    return (
      <div>
        <PageHeader title={t('premium.title')} description={t('premium.description')} actions={syncButton} />
        <div className="rounded-3xl border bg-card p-5 space-y-3" role="alert">
          <p className="text-sm font-medium text-destructive">{t('common.error')}</p>
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            <RefreshCw aria-hidden="true" />
            {t('premium.checkForUpdates')}
          </Button>
        </div>
      </div>
    )
  }

  const { catalogUrl, modelCount, catalog } = data
  const live = catalog.appliedTier === 'live'
  const hasError = Boolean(catalog.lastError)

  return (
    <div>
      <PageHeader title={t('premium.title')} description={t('premium.description')} actions={syncButton} />

      <div className="space-y-8">
        {/* Active model count */}
        <section>
          <div className="rounded-3xl border bg-card p-5">
            <p className="text-xs text-muted-foreground">{t('nav.models')}</p>
            <p className="text-3xl font-semibold tracking-tight tabular-nums mt-1">
              {modelCount.toLocaleString()}
            </p>
          </div>
        </section>

        {/* Catalog feed state */}
        <section>
          <h2 className="text-sm font-medium mb-3">{t('premium.catalogFeed')}</h2>
          <div className="rounded-3xl border bg-card p-5">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`inline-block size-2 rounded-full ${hasError ? 'bg-destructive' : live ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`}
                />
                <span className="text-sm font-medium">
                  {catalog.appliedVersion == null
                    ? t('premium.bundled')
                    : live
                      ? t('premium.liveFeed')
                      : t('premium.monthlySnapshot')}
                </span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  {catalog.appliedVersion ?? t('premium.bundled')}
                </Badge>
                {hasError && <Badge variant="destructive">{t('common.error')}</Badge>}
              </div>
              <span className="text-xs text-muted-foreground">{t('premium.lastChecked', { when: fmtWhen(catalog.lastSyncMs) ?? t('common.never') })}</span>
            </div>
            {catalog.lastError && (
              <p className="text-destructive text-xs mt-2">{t('premium.lastSyncProblem', { error: catalog.lastError })}</p>
            )}

            <div className="mt-4 border-t pt-4">
              <p className="text-xs text-muted-foreground">{t('agents.endpoint')}</p>
              <div className="flex items-center gap-2 mt-1.5">
                <span className="font-mono text-xs break-all min-w-0">{catalogUrl}</span>
                <CopyButton text={catalogUrl} className="size-7 shrink-0" label={t('common.copy')} />
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
