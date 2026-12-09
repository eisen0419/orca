import { useContext, useEffect, useState } from 'react'
import { PickerListbox } from '../composer/pickers/NativeChatPickerParts'
import { encodeCrossHostPickValue } from '../cross-host-client-catalog-store'
import { CrossHostDelegatePickerContext } from './cross-host-delegate-picker-context'
import { CrossHostModelMentionPickerPanel } from './CrossHostModelMentionPickerPanel'

const EXPLICIT_FILE_QUERY_RE =
  /(?:\/|\\|\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|py|rs|go|sh|ya?ml|toml)$)/i

function isExplicitFilePathQuery(query: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) {
    return false
  }
  return EXPLICIT_FILE_QUERY_RE.test(trimmed)
}

export function useCrossHostInlineMentionMenu({
  query,
  drilled,
  listboxId,
  onChoose
}: {
  query: string
  drilled: boolean
  listboxId: string
  onChoose: (value: string) => void
}): React.JSX.Element | null {
  const ctx = useContext(CrossHostDelegatePickerContext)
  const [filesMode, setFilesMode] = useState(false)

  useEffect(() => {
    if (query === '') {
      setFilesMode(false)
    }
  }, [query])

  if (!ctx?.isRemoteCoordinator || drilled || filesMode || isExplicitFilePathQuery(query)) {
    return null
  }

  return (
    <PickerListbox
      id={listboxId}
      panelWidth="34.5rem"
      maxHeight="calc(var(--spacing) * 84)"
      className="overflow-hidden p-0"
    >
      <CrossHostModelMentionPickerPanel
        externalQuery={query}
        onPickReference={(reference) => onChoose(encodeCrossHostPickValue(reference))}
        onSwitchToFiles={() => setFilesMode(true)}
      />
    </PickerListbox>
  )
}
