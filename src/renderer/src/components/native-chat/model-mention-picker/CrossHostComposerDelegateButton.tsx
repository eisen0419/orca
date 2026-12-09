import { useContext, useState } from 'react'
import { AtSign } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { CrossHostDelegatePickerContext } from './cross-host-delegate-picker-context'
import { CrossHostModelMentionPickerPanel } from './CrossHostModelMentionPickerPanel'

export function CrossHostComposerDelegateButton({
  focusComposer
}: {
  focusComposer?: () => void
}): React.JSX.Element | null {
  const ctx = useContext(CrossHostDelegatePickerContext)
  const [open, setOpen] = useState(false)

  if (!ctx?.enabled) {
    return null
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) {
          requestAnimationFrame(() => focusComposer?.())
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="点选委派模型 (@)"
              data-testid="composer-delegate-model-button"
              disabled={ctx.disabled}
              className="cursor-pointer pointer-coarse:size-11"
            >
              <AtSign className="size-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          点选模型与思考模式 (@)
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-[min(34.5rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-border bg-popover p-0 text-popover-foreground shadow-floating"
      >
        <CrossHostModelMentionPickerPanel
          autoFocusSearch
          onPickReference={(reference) => {
            ctx.insertReference(reference)
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
