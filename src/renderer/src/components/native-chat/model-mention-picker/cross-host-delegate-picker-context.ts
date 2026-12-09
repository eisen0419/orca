import {
  createContext,
  useCallback,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject
} from 'react'
import type { OrchestrationAgentReference } from '../../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import type { NativeChatComposerInput } from '../composer/editor/native-chat-composer-input'

export type CrossHostInlineKeyHandler = (event: ReactKeyboardEvent<HTMLDivElement>) => boolean

export type CrossHostDelegatePickerContextValue = {
  enabled: boolean
  disabled: boolean
  isRemoteCoordinator: boolean
  insertReference: (reference: OrchestrationAgentReference) => void
  handleInlineKey: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean
  registerInlineKeyHandler: (handler: CrossHostInlineKeyHandler) => () => void
}

export const CrossHostDelegatePickerContext =
  createContext<CrossHostDelegatePickerContextValue | null>(null)

export function useCrossHostDelegatePickerContextValue(input: {
  textareaRef: RefObject<NativeChatComposerInput | null>
  disabled: boolean
  isComposing: () => boolean
  runtimeEnvironmentId?: string
  hidden?: boolean
}): CrossHostDelegatePickerContextValue {
  const { textareaRef, disabled, isComposing, runtimeEnvironmentId, hidden = false } = input
  const inlineKeyHandlerRef: MutableRefObject<CrossHostInlineKeyHandler | null> = useRef(null)
  const insertReference = useCallback(
    (reference: OrchestrationAgentReference) => {
      const editor = textareaRef.current
      if (!editor || editor.disabled || !editor.insertAgentReferences || isComposing()) {
        return
      }
      editor.insertAgentReferences([reference])
      editor.focus()
    },
    [textareaRef, isComposing]
  )
  const handleInlineKey = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => inlineKeyHandlerRef.current?.(event) ?? false,
    []
  )
  const registerInlineKeyHandler = useCallback((handler: CrossHostInlineKeyHandler) => {
    inlineKeyHandlerRef.current = handler
    return () => {
      if (inlineKeyHandlerRef.current === handler) {
        inlineKeyHandlerRef.current = null
      }
    }
  }, [])
  const isRemoteCoordinator = Boolean(runtimeEnvironmentId)
  return useMemo(
    () => ({
      enabled: !hidden,
      disabled,
      isRemoteCoordinator,
      insertReference,
      handleInlineKey,
      registerInlineKeyHandler
    }),
    [
      hidden,
      disabled,
      isRemoteCoordinator,
      insertReference,
      handleInlineKey,
      registerInlineKeyHandler
    ]
  )
}
