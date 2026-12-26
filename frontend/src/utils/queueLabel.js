/**
 * Row description for the Queued Messages list.
 *
 * Every row must identify its item: who sent it, what kind of comm it is, what it is about
 * (summary, else a body preview, else "<Type> from <sender>") and how many attachments it carries.
 * Plain queued user messages, schedule items and Slack items keep their own labels.
 */

const PREVIEW_MAX = 120
const TITLE_BODY_MAX = 800

/** Comm text as plain one-line text: tags and markdown markers removed, whitespace collapsed. */
export function toPlainText(text) {
  if (!text || typeof text !== 'string') return ''
  return text
    .replace(/<[^>]*>/g, ' ')
    .replace(/```[a-z]*/gi, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~>#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text, max) {
  return text.length > max ? text.slice(0, max).trimEnd() + '…' : text
}

function titleCase(value) {
  if (!value) return ''
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function senderOf(item) {
  if (item.metadata?.schedule_name || item.sender_type === 'schedule') {
    return item.metadata?.schedule_name || 'Schedule'
  }
  if (item.metadata?.relay_inbound) return 'Slack'
  if (item.sender_type === 'system') return 'System'
  if (item.from_user || item.sender_type === 'user') return 'You'
  if (item.from_minion_name) return item.from_minion_name
  if (item.sender_type === 'minion') return 'Minion'
  return null
}

/**
 * @returns {{ kind: 'schedule'|'slack'|'comm'|'plain', label: string, sender: string|null,
 *   type: string|null, attachmentsCount: number, title: string, ariaLabel: string }}
 */
export function describeQueueItem(item) {
  const body = toPlainText(item.content)
  const summary = toPlainText(item.summary)
  const attachmentsCount = Number.isFinite(item.attachments_count)
    ? item.attachments_count
    : (item.attachments?.length || 0)
  const names = (item.attachments || []).map(a => a?.name).filter(Boolean)
  const sender = senderOf(item)
  const commType = item.comm_type || null

  let kind = 'plain'
  let label = ''
  let type = null

  if (item.metadata?.schedule_name) {
    kind = 'schedule'
    label = item.metadata.schedule_name
  } else if (item.metadata?.relay_inbound?.kind === 'monitor') {
    kind = 'slack'
    label = clip(body, PREVIEW_MAX)
  } else if (item.metadata?.relay_inbound) {
    kind = 'slack'
    label = `Slack: ${clip(body, PREVIEW_MAX)}`
  } else {
    // A queued user message is a SYSTEM-type comm from the user with no summary or attachments.
    const isCommRow = !!commType && !(
      commType === 'system' && (item.from_user || item.sender_type === 'user') &&
      !summary && attachmentsCount === 0
    )
    if (isCommRow) {
      kind = 'comm'
      type = titleCase(commType)
      // a summary that is just the start of the body is shown once (as the body preview)
      const dup = summary && body.toLowerCase().startsWith(summary.toLowerCase())
      label = clip((dup ? body : summary) || body, PREVIEW_MAX)
      if (!label) label = `${type} from ${sender || 'unknown sender'}`
    } else {
      label = clip(body, PREVIEW_MAX)
    }
  }
  if (!label) label = attachmentsCount > 0 ? 'Attachment only' : 'Empty message'

  const lines = []
  if (kind === 'comm') lines.push(`${type} from ${sender || 'unknown sender'}`)
  else if (kind === 'schedule') lines.push(`Schedule: ${label}`)
  if (summary) lines.push(`Summary: ${summary}`)
  if (body && !(kind === 'schedule' && body === label)) {
    lines.push(summary ? '' : null, clip(body, TITLE_BODY_MAX))
  }
  if (attachmentsCount > 0) {
    const shown = names.length ? `: ${names.join(', ')}${attachmentsCount > names.length ? ', …' : ''}` : ''
    lines.push('', `${attachmentsCount} ${attachmentsCount === 1 ? 'attachment' : 'attachments'}${shown}`)
  }
  const title = lines.filter(l => l !== null).join('\n').trim() || label

  const ariaParts = []
  if (kind === 'comm') ariaParts.push(`${type} from ${sender || 'unknown sender'}`)
  ariaParts.push(label)
  if (attachmentsCount > 0) {
    ariaParts.push(`${attachmentsCount} ${attachmentsCount === 1 ? 'attachment' : 'attachments'}`)
  }

  return {
    kind,
    label,
    sender: kind === 'comm' ? sender : null,
    type,
    attachmentsCount,
    title,
    ariaLabel: ariaParts.join(', '),
  }
}
