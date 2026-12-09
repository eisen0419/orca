import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Search, Star } from 'lucide-react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { cn } from '@/lib/class-names'
import type { OrchestrationAgentReference } from '../../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import type {
  CrossHostDelegateCatalogAgent,
  CrossHostDelegateCatalogModel
} from '../../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import { useCrossHostClientDelegateCatalog } from '../cross-host-client-catalog-store'
import {
  buildCrossHostDelegateModelReference,
  ensureCrossHostFavoriteSeeds,
  resolveModelEffortChoices,
  resolveSelectedEffortForModel,
  setCrossHostModelEffort,
  setCrossHostPickerCategory,
  toCrossHostModelKey,
  toggleCrossHostModelFavorite,
  useCrossHostModelPickerPreferences,
  type CrossHostModelPickerCategory
} from '../cross-host-model-picker-preferences'
import { CrossHostDelegatePickerContext } from './cross-host-delegate-picker-context'
import {
  CrossHostModelCategoryRail,
  CrossHostModelReasoningPane
} from './CrossHostModelPickerParts'

type PickerModelRow = {
  key: string
  agentGroup: CrossHostDelegateCatalogAgent
  model: CrossHostDelegateCatalogModel
  isFavorite: boolean
}

export function CrossHostModelMentionPickerPanel({
  externalQuery,
  autoFocusSearch = false,
  onPickReference,
  onSwitchToFiles
}: {
  externalQuery?: string
  autoFocusSearch?: boolean
  onPickReference: (reference: OrchestrationAgentReference) => void
  onSwitchToFiles?: () => void
}): React.JSX.Element {
  const pickerCtx = useContext(CrossHostDelegatePickerContext)
  const { machineName, agents } = useCrossHostClientDelegateCatalog()
  const prefs = useCrossHostModelPickerPreferences()
  const [internalSearch, setInternalSearch] = useState('')
  const [focusedModelKey, setFocusedModelKey] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    ensureCrossHostFavoriteSeeds(agents)
  }, [agents])

  useEffect(() => {
    if (autoFocusSearch) {
      const frame = requestAnimationFrame(() => searchInputRef.current?.focus())
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [autoFocusSearch])

  const effectiveCategory: CrossHostModelPickerCategory = useMemo(() => {
    if (prefs.selectedCategory === 'favorites') {
      return 'favorites'
    }
    return agents.some((g) => g.agent === prefs.selectedCategory)
      ? prefs.selectedCategory
      : (agents[0]?.agent ?? 'favorites')
  }, [agents, prefs.selectedCategory])

  const rawSearch = (externalQuery ?? internalSearch).trim().toLowerCase()

  const allRows = useMemo<PickerModelRow[]>(() => {
    const list: PickerModelRow[] = []
    for (const agentGroup of agents) {
      for (const model of agentGroup.models) {
        const key = toCrossHostModelKey(agentGroup.agent, model.id)
        list.push({
          key,
          agentGroup,
          model,
          isFavorite: prefs.favorites.includes(key)
        })
      }
    }
    return list
  }, [agents, prefs.favorites])

  const visibleRows = useMemo<PickerModelRow[]>(() => {
    if (rawSearch.length > 0) {
      return allRows.filter((row) => {
        const haystack =
          `${row.agentGroup.label} ${row.model.label} ${row.model.id} ${row.model.subProvider ?? ''}`.toLowerCase()
        return haystack.includes(rawSearch)
      })
    }
    if (effectiveCategory === 'favorites') {
      const byKey = new Map(allRows.map((row) => [row.key, row]))
      return prefs.favorites
        .map((favKey) => byKey.get(favKey))
        .filter((row): row is PickerModelRow => row !== undefined)
    }
    return allRows.filter((row) => row.agentGroup.agent === effectiveCategory)
  }, [allRows, effectiveCategory, prefs.favorites, rawSearch])

  const activeRow = useMemo<PickerModelRow | null>(() => {
    if (visibleRows.length === 0) {
      return null
    }
    if (focusedModelKey) {
      const matched = visibleRows.find((row) => row.key === focusedModelKey)
      if (matched) {
        return matched
      }
    }
    return visibleRows[0] ?? null
  }, [visibleRows, focusedModelKey])

  const activeEfforts = useMemo(
    () => (activeRow ? resolveModelEffortChoices(activeRow.model) : []),
    [activeRow]
  )
  const activeEffortChoice = useMemo(
    () =>
      activeRow
        ? resolveSelectedEffortForModel(activeRow.agentGroup.agent, activeRow.model, prefs)
        : null,
    [activeRow, prefs]
  )

  const commitRowPick = (row: PickerModelRow, explicitEffortId?: string): void => {
    if (explicitEffortId) {
      setCrossHostModelEffort(row.agentGroup.agent, row.model.id, explicitEffortId)
    }
    const built = buildCrossHostDelegateModelReference({
      agentGroup: row.agentGroup,
      model: row.model,
      ...(explicitEffortId ? { effortId: explicitEffortId } : {}),
      prefs
    })
    onPickReference(built.reference)
  }

  const handleNavigationKey = (
    event: React.KeyboardEvent<HTMLDivElement>,
    interceptTab: boolean
  ): boolean => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const digit = Number.parseInt(event.key, 10)
      if (digit >= 1 && digit <= 9) {
        const targetRow = visibleRows[digit - 1]
        if (targetRow) {
          event.preventDefault()
          event.stopPropagation()
          commitRowPick(targetRow)
          return true
        }
      }
    }
    if (visibleRows.length === 0) {
      return false
    }
    const currentIdx = activeRow ? visibleRows.findIndex((r) => r.key === activeRow.key) : 0
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = visibleRows[(currentIdx + 1) % visibleRows.length]
      if (next) {
        setFocusedModelKey(next.key)
      }
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const prev = visibleRows[(currentIdx - 1 + visibleRows.length) % visibleRows.length]
      if (prev) {
        setFocusedModelKey(prev.key)
      }
      return true
    }
    const isPickKey =
      (event.key === 'Enter' || (interceptTab && event.key === 'Tab')) && !event.shiftKey
    if (isPickKey && activeRow) {
      event.preventDefault()
      event.stopPropagation()
      commitRowPick(activeRow)
      return true
    }
    return false
  }

  const latestNavHandlerRef = useRef(handleNavigationKey)
  latestNavHandlerRef.current = handleNavigationKey

  useEffect(() => {
    if (externalQuery === undefined || !pickerCtx) {
      return undefined
    }
    return pickerCtx.registerInlineKeyHandler((event) => latestNavHandlerRef.current(event, true))
  }, [externalQuery, pickerCtx])

  return (
    <div
      data-testid="cross-host-model-mention-picker"
      onKeyDown={(event) => handleNavigationKey(event, false)}
      className="flex h-80 w-full overflow-hidden bg-popover text-popover-foreground"
    >
      <CrossHostModelCategoryRail
        agents={agents}
        selectedCategory={effectiveCategory}
        onSelectCategory={(category) => {
          setCrossHostPickerCategory(category)
          setFocusedModelKey(null)
        }}
        onSwitchToFiles={onSwitchToFiles}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          {externalQuery === undefined ? (
            <input
              ref={searchInputRef}
              type="text"
              value={internalSearch}
              onChange={(event) => {
                setInternalSearch(event.target.value)
                setFocusedModelKey(null)
              }}
              placeholder="搜索模型..."
              aria-label="搜索模型"
              data-testid="model-picker-search-input"
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-0"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {externalQuery ? `@${externalQuery}` : '搜索模型...（直接输入筛选）'}
            </span>
          )}
          {onSwitchToFiles ? (
            <button
              type="button"
              onPointerDown={(event) => event.preventDefault()}
              onClick={onSwitchToFiles}
              className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2"
            >
              文件
            </button>
          ) : null}
        </div>

        <div
          role="listbox"
          aria-label="可选大模型"
          className="scrollbar-sleek flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5"
        >
          {visibleRows.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
              <span>
                {effectiveCategory === 'favorites' && rawSearch.length === 0
                  ? '暂无收藏模型，点击任意模型右侧星标即可加入收藏'
                  : '没有匹配的模型'}
              </span>
              {effectiveCategory === 'favorites' && rawSearch.length === 0 && agents[0] ? (
                <button
                  type="button"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setCrossHostPickerCategory(agents[0]!.agent)}
                  className="cursor-pointer rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2"
                >
                  浏览 {agents[0].label} 模型
                </button>
              ) : null}
            </div>
          ) : (
            visibleRows.map((row, index) => {
              const selected = activeRow?.key === row.key
              const shortcutBadge = index < 9 ? `⌘${index + 1}` : null
              return (
                <div key={row.key} className="group/model-row relative">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-testid={`model-picker-row-${row.agentGroup.agent}-${row.model.id}`}
                    onPointerDown={(event) => event.preventDefault()}
                    onMouseMove={(event) => {
                      if ((event.movementX !== 0 || event.movementY !== 0) && !selected) {
                        setFocusedModelKey(row.key)
                      }
                    }}
                    onClick={() => commitRowPick(row)}
                    className={cn(
                      'flex h-8 w-full cursor-pointer items-center gap-2 rounded-md pr-16 pl-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
                      selected
                        ? 'bg-accent font-medium text-accent-foreground'
                        : 'text-popover-foreground hover:bg-accent/60 hover:text-accent-foreground'
                    )}
                  >
                    <AgentIcon agent={row.agentGroup.agent} size={15} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{row.model.label}</span>
                    {selected ? <Check className="size-3.5 shrink-0 text-foreground" /> : null}
                    {row.model.subProvider ? (
                      <span className="max-w-[3.5rem] shrink-0 truncate text-2xs text-muted-foreground">
                        {row.model.subProvider}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    aria-label={row.isFavorite ? '取消收藏该模型' : '收藏该模型'}
                    aria-pressed={row.isFavorite}
                    data-testid={`model-picker-fav-${row.agentGroup.agent}-${row.model.id}`}
                    onPointerDown={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    }}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleCrossHostModelFavorite(row.agentGroup.agent, row.model.id)
                    }}
                    className={cn(
                      'absolute top-1/2 right-9 flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md transition-colors outline-none hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
                      row.isFavorite
                        ? 'text-chat-warning'
                        : selected
                          ? 'text-muted-foreground'
                          : 'hidden text-muted-foreground group-hover/model-row:flex'
                    )}
                  >
                    <Star className={cn('size-3.5', row.isFavorite && 'fill-current')} />
                  </button>
                  {shortcutBadge ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded bg-muted px-1 py-0.5 font-mono text-2xs text-muted-foreground"
                    >
                      {shortcutBadge}
                    </span>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      </div>

      <CrossHostModelReasoningPane
        model={activeRow?.model ?? null}
        efforts={activeEfforts}
        selectedEffortId={activeEffortChoice?.id ?? null}
        machineName={machineName}
        onChooseEffort={(effortId) => {
          if (activeRow) {
            commitRowPick(activeRow, effortId)
          }
        }}
      />
    </div>
  )
}
