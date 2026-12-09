export type ShellToken = {
  value: string
  leadingTilde: boolean
  leadingHomeVar: boolean
  hasCommandSubstitution: boolean
  hasUnquotedWildcard: boolean
}

export function extractCommandSubstitutions(cmd: string): string[] {
  const subs: string[] = []
  let mode: 'none' | 'single' | 'double' = 'none'
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!
    if (mode === 'single') {
      if (ch === "'") {
        mode = 'none'
      }
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      i += 1
      continue
    }
    if (mode === 'double' && ch === '"') {
      mode = 'none'
      continue
    }
    if (mode === 'none' && ch === "'") {
      mode = 'single'
      continue
    }
    if (mode === 'none' && ch === '"') {
      mode = 'double'
      continue
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let subMode: 'none' | 'single' | 'double' = 'none'
      for (; j < cmd.length && depth > 0; j += 1) {
        const c = cmd[j]!
        if (subMode === 'single') {
          if (c === "'") {
            subMode = 'none'
          }
          continue
        }
        if (c === '\\' && j + 1 < cmd.length) {
          j += 1
          continue
        }
        if (subMode === 'double') {
          if (c === '"') {
            subMode = 'none'
          }
          continue
        }
        if (c === "'") {
          subMode = 'single'
        } else if (c === '"') {
          subMode = 'double'
        } else if (c === '(') {
          depth += 1
        } else if (c === ')') {
          depth -= 1
        }
      }
      subs.push(cmd.slice(i + 2, depth === 0 ? j - 1 : j))
      i = j - 1
      continue
    }
    if (ch === '`') {
      let j = i + 1
      for (; j < cmd.length; j += 1) {
        if (cmd[j] === '\\' && j + 1 < cmd.length) {
          j += 1
          continue
        }
        if (cmd[j] === '`') {
          break
        }
      }
      subs.push(cmd.slice(i + 1, j))
      i = j
    }
  }
  return subs
}

export function splitTopLevelShellSegments(cmd: string): string[] {
  const segments: string[] = []
  let start = 0
  let mode: 'none' | 'single' | 'double' = 'none'
  let parenDepth = 0
  let inBacktick = false
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!
    if (mode === 'single') {
      if (ch === "'") {
        mode = 'none'
      }
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      i += 1
      continue
    }
    if (inBacktick) {
      if (ch === '`') {
        inBacktick = false
      }
      continue
    }
    if (mode === 'double') {
      if (ch === '"') {
        mode = 'none'
      }
      continue
    }
    if (ch === "'") {
      mode = 'single'
    } else if (ch === '"') {
      mode = 'double'
    } else if (ch === '`') {
      inBacktick = true
    } else if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1
    } else if (parenDepth === 0) {
      if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        segments.push(cmd.slice(start, i))
        i += 1
        start = i + 1
      } else if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
        segments.push(cmd.slice(start, i))
        start = i + 1
      }
    }
  }
  segments.push(cmd.slice(start))
  return segments.map((s) => s.trim()).filter(Boolean)
}

export function unwrapCompoundGroupBody(segment: string): string | null {
  let rest = segment.trim()
  let changed = true
  while (changed) {
    changed = false
    const bang = /^!\s+([\s\S]+)$/.exec(rest)
    if (bang) {
      rest = bang[1]!.trim()
      changed = true
    }
    const assign =
      /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'\\]+)\s+([\s\S]+)$/.exec(rest)
    if (assign) {
      rest = assign[1]!.trim()
      changed = true
    }
    const timed =
      /^(?:\/usr\/bin\/)?time(?:\s+(?:--|-p|-l|-v|-a|-q|--portability|--verbose|--quiet|(?:-f|--format|-o|--output)\s+\S+))*\s+([\s\S]+)$/.exec(
        rest
      )
    if (timed) {
      rest = timed[1]!.trim()
      changed = true
    }
  }
  if (rest.startsWith('(') && rest.endsWith(')')) {
    return rest.slice(1, -1)
  }
  return null
}

export function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let i = 0
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i]!)) {
      i += 1
    }
    if (i >= segment.length) {
      break
    }
    let value = ''
    let mode: 'none' | 'single' | 'double' = 'none'
    let leadingTilde = false
    let leadingHomeVar = false
    let hasCommandSubstitution = false
    let hasUnquotedWildcard = false
    const tokenStart = i
    for (; i < segment.length; i += 1) {
      const ch = segment[i]!
      if (mode === 'none' && /\s/.test(ch)) {
        break
      }
      if (mode === 'single') {
        if (ch === "'") {
          mode = 'none'
        } else {
          value += ch
        }
        continue
      }
      if (mode === 'double') {
        if (ch === '"') {
          mode = 'none'
        } else if (ch === '\\' && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1]!)) {
          i += 1
          value += segment[i]!
        } else {
          if ((ch === '$' && segment[i + 1] === '(') || ch === '`') {
            hasCommandSubstitution = true
          } else if (
            ch === '$' &&
            value.length === 0 &&
            /^\$\{?HOME\}?(?=\/|"|$)/.test(segment.slice(i))
          ) {
            leadingHomeVar = true
          }
          value += ch
        }
        continue
      }
      if (ch === "'") {
        mode = 'single'
      } else if (ch === '"') {
        mode = 'double'
      } else if (ch === '\\' && i + 1 < segment.length) {
        i += 1
        value += segment[i]!
      } else if (ch === '$' && segment[i + 1] === '(') {
        hasCommandSubstitution = true
        let depth = 1
        value += '$('
        i += 2
        for (; i < segment.length && depth > 0; i += 1) {
          const c = segment[i]!
          if (c === '(') {
            depth += 1
          } else if (c === ')') {
            depth -= 1
          }
          value += c
        }
        i -= 1
      } else if (ch === '`') {
        hasCommandSubstitution = true
        value += '`'
        i += 1
        for (; i < segment.length; i += 1) {
          value += segment[i]!
          if (segment[i] === '`') {
            break
          }
        }
      } else {
        if (
          i === tokenStart &&
          ch === '~' &&
          (segment[i + 1] === undefined || segment[i + 1] === '/' || /\s/.test(segment[i + 1]!))
        ) {
          leadingTilde = true
        }
        if (
          ch === '$' &&
          value.length === 0 &&
          /^\$\{?HOME\}?(?=\/|\s|"|'|$)/.test(segment.slice(i))
        ) {
          leadingHomeVar = true
        }
        if (ch === '*') {
          hasUnquotedWildcard = true
        }
        value += ch
      }
    }
    if (value.length > 0) {
      tokens.push({
        value,
        leadingTilde,
        leadingHomeVar,
        hasCommandSubstitution,
        hasUnquotedWildcard
      })
    }
  }
  return tokens
}
