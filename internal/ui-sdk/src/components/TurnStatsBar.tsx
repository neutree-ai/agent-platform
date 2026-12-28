import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { formatTokenCount } from '../lib/format-tokens'
import { cn } from '../lib/utils'
import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const TURN_WARN_THRESHOLD = 150
const CONTEXT_WARN_THRESHOLD = 80
// Absolute, not a share of the window: every model call re-reads the whole
// context, so a 1M-window session is already expensive well below 80%.
const CONTEXT_COST_THRESHOLD = 400_000

interface TurnStatsBarProps {
  turns: number
  contextTokens?: number
  contextWindow?: number
}

function contextColor(pct: number, costly: boolean): string {
  if (pct > CONTEXT_WARN_THRESHOLD) return 'bg-destructive'
  if (costly || pct > 60) return 'bg-warning'
  return 'bg-info'
}

export function TurnStatsBar({ turns, contextTokens, contextWindow }: TurnStatsBarProps) {
  const { t } = useTranslation()
  if (turns <= 0 && !contextTokens) return null

  const turnWarn = turns > TURN_WARN_THRESHOLD
  const turnLabel = turns > 0 ? t('components.chat.turnStatsBar.turns', { count: turns }) : null

  const contextPct =
    contextTokens && contextWindow
      ? Math.min(Math.round((contextTokens / contextWindow) * 100), 100)
      : null
  const contextWarn = contextPct != null && contextPct > CONTEXT_WARN_THRESHOLD
  const contextCostly = contextPct != null && contextTokens! > CONTEXT_COST_THRESHOLD

  return (
    <div
      className={cn(
        'px-3 py-1 text-mini text-muted-foreground text-right border-t border-border flex items-center justify-end gap-3',
        contextCostly && 'border-warning/30 bg-warning/10',
      )}
    >
      {contextPct != null && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="flex items-center gap-1.5 cursor-default">
              {contextCostly && (
                <span className="flex items-center gap-1 font-medium text-warning">
                  <TriangleAlert className="h-3 w-3 shrink-0" aria-hidden />
                  {t('components.chat.turnStatsBar.contextCostly', {
                    used: formatTokenCount(contextTokens!),
                  })}
                </span>
              )}
              <div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${contextColor(contextPct, contextCostly)}`}
                  style={{ width: `${contextPct}%` }}
                />
              </div>
              <span className={contextWarn ? 'text-destructive' : undefined}>{contextPct}%</span>
            </div>
          </TooltipTrigger>
          <TooltipContent side="top" className={contextCostly ? 'max-w-xs text-left' : undefined}>
            {t('components.chat.turnStatsBar.context', {
              used: formatTokenCount(contextTokens!),
              total: formatTokenCount(contextWindow!),
            })}
            {contextCostly ? (
              <p className="mt-1 text-muted-foreground">
                {t('components.chat.turnStatsBar.contextCostlyHint', {
                  threshold: CONTEXT_COST_THRESHOLD / 1000,
                })}
              </p>
            ) : contextWarn ? (
              ` - ${t('components.chat.turnStatsBar.contextWarning')}`
            ) : (
              ''
            )}
          </TooltipContent>
        </Tooltip>
      )}
      {turnLabel &&
        (turnWarn ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-destructive cursor-default">{turnLabel}</span>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('components.chat.turnStatsBar.turnWarning')}
            </TooltipContent>
          </Tooltip>
        ) : (
          <span>{turnLabel}</span>
        ))}
    </div>
  )
}
