import {
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type Editor,
  type NodeViewProps
} from '@tiptap/react'
import { Users } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { AgentTypeIcon } from '@/components/agent/icons/agent-type-icon'
import { NativeChatPromptPill } from './NativeChatPromptPill'
import {
  agentReferenceToken,
  type OrchestrationAgentReference
} from '../../../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import { closeHistory } from '@tiptap/pm/history'

function AgentReferencePill({ node, selected }: NodeViewProps): React.JSX.Element {
  const t = useTranslate()
  const label = String(node.attrs.label)
  const agentType = String(node.attrs.agentType ?? '')
  return (
    <NodeViewWrapper
      as="span"
      className="inline"
      contentEditable={false}
      data-native-chat-agent-reference={node.attrs.address}
    >
      <NativeChatPromptPill
        icon={Users}
        // The agent's logo where it was picked from a list that knows it; older drafts keep the generic icon.
        avatar={
          agentType ? (
            <AgentTypeIcon agentType={agentType} size={12} className="size-3" />
          ) : undefined
        }
        label={label}
        spokenLabel={t('components.native-chat.composer.agentPillLabel', 'Agent: {{name}}', {
          name: label
        })}
        selected={selected}
      />
    </NodeViewWrapper>
  )
}

export const NativeChatAgentReference = Node.create({
  name: 'nativeChatAgentReference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    label: { default: '' },
    address: { default: '' },
    hostKey: { default: '' },
    agentType: { default: '' }
  }),
  addNodeView: () => ReactNodeViewRenderer(AgentReferencePill),
  renderText: ({ node }) =>
    agentReferenceToken({
      label: String(node.attrs.label),
      address: String(node.attrs.address),
      hostKey: String(node.attrs.hostKey)
    }),
  renderHTML: ({ node }) => [
    'span',
    { 'data-native-chat-agent-reference': node.attrs.address },
    `@${node.attrs.label}`
  ]
})

function delegateBaseModelIdentity(address: string): string | null {
  const match = /^delegate:([a-z0-9_-]+(?:\/[a-zA-Z0-9._:/-]+?)?)(?:#[a-z0-9_-]+)?@client$/i.exec(
    address
  )
  return match?.[1] ? match[1].toLowerCase() : null
}

/** A draft holds each agent once: references already in it are skipped, while re-picking a client
 *  delegate model with a new reasoning effort updates its existing pill in place. */
export function insertAgentReferences(
  editor: Editor,
  candidates: OrchestrationAgentReference[]
): void {
  if (!editor.isEditable) {
    return
  }
  const present = new Set<string>()
  const delegatePosByBase = new Map<string, number>()
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === NativeChatAgentReference.name) {
      const hostKey = String(node.attrs.hostKey ?? '')
      const address = String(node.attrs.address ?? '')
      present.add(`${hostKey}\0${address}`)
      const baseIdentity = delegateBaseModelIdentity(address)
      if (baseIdentity) {
        delegatePosByBase.set(`${hostKey}\0${baseIdentity}`, pos)
      }
    }
  })

  const inPlaceUpdates: { pos: number; attrs: OrchestrationAgentReference }[] = []
  const references: OrchestrationAgentReference[] = []
  for (const candidate of candidates) {
    const exactKey = `${candidate.hostKey}\0${candidate.address}`
    if (present.has(exactKey)) {
      continue
    }
    present.add(exactKey)
    const baseIdentity = delegateBaseModelIdentity(candidate.address)
    const existingPos = baseIdentity
      ? delegatePosByBase.get(`${candidate.hostKey}\0${baseIdentity}`)
      : undefined
    if (existingPos !== undefined) {
      inPlaceUpdates.push({ pos: existingPos, attrs: candidate })
    } else {
      references.push(candidate)
    }
  }

  if (inPlaceUpdates.length > 0) {
    let tr = closeHistory(editor.state.tr)
    for (const update of inPlaceUpdates) {
      tr = tr.setNodeMarkup(update.pos, undefined, {
        ...update.attrs,
        agentType: update.attrs.agentType ?? ''
      })
    }
    editor.view.dispatch(closeHistory(tr))
  }

  if (references.length === 0) {
    return
  }
  const { $to } = editor.state.selection
  const nextNode = $to.nodeAfter
  const endsNonFinalLine =
    !nextNode && $to.depth > 0 && $to.after(1) < editor.state.doc.content.size
  const hasRightSeparator = nextNode?.isText ? /^\s/u.test(nextNode.text ?? '') : endsNonFinalLine
  editor.view.dispatch(closeHistory(editor.state.tr))
  editor.commands.insertContent(
    references.flatMap((attrs, index) => [
      {
        type: NativeChatAgentReference.name,
        attrs: { ...attrs, agentType: attrs.agentType ?? '' }
      },
      ...(index < references.length - 1 || !hasRightSeparator ? [{ type: 'text', text: ' ' }] : [])
    ])
  )
  editor.view.dispatch(closeHistory(editor.state.tr))
}
