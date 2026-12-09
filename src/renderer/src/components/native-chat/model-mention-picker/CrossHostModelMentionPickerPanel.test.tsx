// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OrchestrationAgentReference } from '../../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import { resetCrossHostClientCatalogCacheForTests } from '../cross-host-client-catalog-store'
import {
  getCrossHostModelPickerPreferences,
  resetCrossHostModelPickerPreferencesForTests
} from '../cross-host-model-picker-preferences'
import { CrossHostModelMentionPickerPanel } from './CrossHostModelMentionPickerPanel'

describe('CrossHostModelMentionPickerPanel T3-style 3-column categorized + favorites + reasoning picker', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    resetCrossHostClientCatalogCacheForTests()
    resetCrossHostModelPickerPreferencesForTests()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    resetCrossHostModelPickerPreferencesForTests()
  })

  it('switches provider categories, toggles favorites, and picks a reasoning mode by mouse click', () => {
    const picked: OrchestrationAgentReference[] = []
    act(() => {
      root.render(
        <CrossHostModelMentionPickerPanel
          onPickReference={(ref) => {
            picked.push(ref)
          }}
        />
      )
    })

    // Seeded favorites should render in the default ★ Favorites view
    const favoritesTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-picker-category-favorites"]'
    )
    expect(favoritesTab?.getAttribute('aria-selected')).toBe('true')
    expect(container.textContent).toContain('GPT-6.2-Sol')
    expect(container.textContent).toContain('GPT-6.2-Astra')
    expect(container.textContent).toContain('Gemini 4 Neon')
    expect(container.textContent).toContain('Reasoning')
    expect(container.textContent).toContain('Extra High')
    expect(container.textContent).toContain('Ultra')

    // Switch to Antigravity category tab
    const agyTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-picker-category-antigravity"]'
    )
    expect(agyTab).not.toBeNull()
    act(() => {
      agyTab?.click()
    })
    expect(container.textContent).toContain('Gemini 4 Neon')
    expect(container.textContent).not.toContain('GPT-6.2-Sol')

    // Toggle favorite star on Gemini 4 Neon without triggering a model pick
    const favButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-picker-fav-antigravity-gemini-4-neon"]'
    )
    expect(favButton).not.toBeNull()
    act(() => {
      favButton?.click()
    })
    expect(picked).toHaveLength(0)
    expect(getCrossHostModelPickerPreferences().favorites).not.toContain(
      'antigravity:gemini-4-neon'
    )

    // Re-favorite Gemini 4 Neon
    act(() => {
      favButton?.click()
    })
    expect(getCrossHostModelPickerPreferences().favorites).toContain('antigravity:gemini-4-neon')

    // Click Extra High in the right Reasoning column -> persists effort and emits reference!
    const xhighBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-picker-reasoning-xhigh"]'
    )
    expect(xhighBtn).not.toBeNull()
    act(() => {
      xhighBtn?.click()
    })
    expect(picked).toHaveLength(1)
    expect(picked[0]?.label).toBe('Antigravity · Gemini 4 Neon (Extra High)')
    expect(picked[0]?.address).toBe('delegate:antigravity/gemini-4-neon#xhigh@client')
    expect(getCrossHostModelPickerPreferences().effortByModelKey['antigravity:gemini-4-neon']).toBe(
      'xhigh'
    )
  })
})
