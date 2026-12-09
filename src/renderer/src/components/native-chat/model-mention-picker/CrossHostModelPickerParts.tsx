import { Check, FolderOpen, Star } from 'lucide-react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { cn } from '@/lib/class-names'
import type {
  CrossHostDelegateCatalogAgent,
  CrossHostDelegateCatalogModel,
  CrossHostDelegateEffortChoice
} from '../../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import type { CrossHostModelPickerCategory } from '../cross-host-model-picker-preferences'

export function CrossHostModelCategoryRail({
  agents,
  selectedCategory,
  onSelectCategory,
  onSwitchToFiles
}: {
  agents: readonly CrossHostDelegateCatalogAgent[]
  selectedCategory: CrossHostModelPickerCategory
  onSelectCategory: (category: CrossHostModelPickerCategory) => void
  onSwitchToFiles?: () => void
}): React.JSX.Element {
  const favoritesSelected = selectedCategory === 'favorites'
  return (
    <div
      role="tablist"
      aria-orientation="vertical"
      aria-label="模型分类"
      className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-border bg-muted/20 py-2"
    >
      <button
        type="button"
        role="tab"
        aria-selected={favoritesSelected}
        aria-label="收藏模型"
        title="收藏模型"
        data-testid="model-picker-category-favorites"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onSelectCategory('favorites')}
        className={cn(
          'relative flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
          favoritesSelected
            ? 'bg-accent text-accent-foreground'
            : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
        )}
      >
        <Star className={cn('size-4', favoritesSelected && 'fill-current')} />
        {favoritesSelected ? (
          <span
            aria-hidden="true"
            className="absolute top-1.5 -right-1.5 h-5 w-[3px] rounded-full bg-primary"
          />
        ) : null}
      </button>
      <div aria-hidden="true" className="my-0.5 h-px w-5 bg-border" />
      {agents.map((group) => {
        const active = selectedCategory === group.agent
        return (
          <button
            key={group.agent}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={group.label}
            title={group.label}
            data-testid={`model-picker-category-${group.agent}`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onSelectCategory(group.agent)}
            className={cn(
              'relative flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
              active
                ? 'bg-accent text-accent-foreground'
                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
            )}
          >
            <AgentIcon agent={group.agent} size={18} className="shrink-0" />
            {active ? (
              <span
                aria-hidden="true"
                className="absolute top-1.5 -right-1.5 h-5 w-[3px] rounded-full bg-primary"
              />
            ) : null}
          </button>
        )
      })}
      {onSwitchToFiles ? (
        <button
          type="button"
          aria-label="切换到文件提及"
          title="引用工作区文件 (@)"
          data-testid="model-picker-switch-files"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onSwitchToFiles}
          className="mt-auto flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2"
        >
          <FolderOpen className="size-4" />
        </button>
      ) : null}
    </div>
  )
}

export function CrossHostModelReasoningPane({
  model,
  efforts,
  selectedEffortId,
  machineName,
  onChooseEffort
}: {
  model: CrossHostDelegateCatalogModel | null
  efforts: readonly CrossHostDelegateEffortChoice[]
  selectedEffortId: string | null
  machineName: string
  onChooseEffort: (effortId: string) => void
}): React.JSX.Element {
  const shortTitle = model?.shortLabel ?? model?.label ?? ''
  return (
    <div className="flex w-40 shrink-0 flex-col justify-between border-l border-border bg-popover sm:w-44">
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
          <span className="text-xs font-medium text-muted-foreground">Reasoning</span>
          <span
            className="max-w-[5.5rem] truncate text-xs text-muted-foreground"
            title={shortTitle}
          >
            {shortTitle}
          </span>
        </div>
        {model ? (
          <div
            role="listbox"
            aria-label="思考模式"
            className="scrollbar-sleek flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5"
          >
            {efforts.map((choice) => {
              const active = choice.id === selectedEffortId
              const isDefault = choice.id === model.defaultEffort
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`model-picker-reasoning-${choice.id}`}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => onChooseEffort(choice.id)}
                  className={cn(
                    'flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
                    active
                      ? 'bg-accent font-medium text-accent-foreground'
                      : 'text-popover-foreground hover:bg-accent/60 hover:text-accent-foreground'
                  )}
                >
                  <span className="truncate">{choice.label}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {isDefault ? (
                      <span className="text-2xs text-muted-foreground">默认</span>
                    ) : null}
                    {active ? <Check className="size-3.5 text-foreground" /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center p-3 text-center text-xs text-muted-foreground">
            选择左侧模型后可指定思考深度
          </div>
        )}
      </div>
      <div className="border-t border-border px-3 py-2">
        <div className="text-2xs text-muted-foreground">执行方式</div>
        <div className="truncate text-xs font-medium text-foreground" title={machineName}>
          {machineName} · 免弹窗直答
        </div>
      </div>
    </div>
  )
}
