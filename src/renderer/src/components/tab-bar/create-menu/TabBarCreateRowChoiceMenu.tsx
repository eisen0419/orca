import React, { useEffect, useRef, useState } from 'react'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { cn } from '@/lib/class-names'
import { formatShortcutKeyComboDetails } from '@/lib/keyboard/useShortcutLabel'
import { useAppStore } from '@/store/index'
import type { KeybindingActionId } from '../../../../../shared/keybindings/types'
import type { TabBarCreateRowChoice } from './tab-bar-create-row-item'

export function TabBarCreateRowChoiceMenu({
  choices,
  preferredChoiceId,
  shortcutActionId,
  onPick,
  onDismiss
}: {
  choices: readonly TabBarCreateRowChoice[]
  preferredChoiceId?: string | null
  shortcutActionId?: KeybindingActionId
  onPick: (choice: TabBarCreateRowChoice) => void
  onDismiss: () => void
}): React.JSX.Element {
  const keybindings = useAppStore((state) => state.keybindings)
  const [shortcut] = shortcutActionId
    ? formatShortcutKeyComboDetails(shortcutActionId, keybindings)
    : []
  const initialIndex = Math.max(
    0,
    preferredChoiceId ? choices.findIndex((c) => c.id === preferredChoiceId) : 0
  )
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const activeIndex =
    selectedIndex !== null && selectedIndex < choices.length ? selectedIndex : initialIndex
  const firstBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const frame = requestAnimationFrame(() => firstBtnRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <div
      role="group"
      aria-label="选择浏览器运行位置"
      data-testid="tab-create-browser-host-choices"
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          event.stopPropagation()
          setSelectedIndex((activeIndex + 1) % choices.length)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          setSelectedIndex((activeIndex - 1 + choices.length) % choices.length)
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.stopPropagation()
          const target = choices[activeIndex] ?? choices[0]
          if (target) {
            onPick(target)
          }
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onDismiss()
        }
      }}
      className="mx-1 mt-1 mb-0.5 flex flex-col gap-0.5 rounded-lg border border-border bg-muted/40 p-1"
    >
      {choices.map((choice, index) => {
        const active = index === activeIndex
        return (
          <button
            key={choice.id}
            ref={index === initialIndex ? firstBtnRef : null}
            type="button"
            role="menuitem"
            aria-label={choice.ariaLabel ?? choice.label}
            data-testid={`new-browser-choice-${choice.id}`}
            onMouseMove={(event) => {
              if ((event.movementX !== 0 || event.movementY !== 0) && !active) {
                setSelectedIndex(index)
              }
            }}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onPick(choice)
            }}
            className={cn(
              'flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring forced-colors:focus-visible:outline-2',
              active
                ? 'bg-accent font-medium text-accent-foreground'
                : 'text-popover-foreground hover:bg-accent/60 hover:text-accent-foreground'
            )}
          >
            <span className="flex shrink-0 items-center text-muted-foreground">{choice.icon}</span>
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
            {choice.badge ? (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                {choice.badge}
              </span>
            ) : null}
            {choice.showItemShortcut && shortcut ? (
              <ShortcutKeyCombo keys={shortcut.keys} doubleTap={shortcut.doubleTap} />
            ) : null}
          </button>
        )
      })}
    </div>
  )
}
