import { describe, it, expect } from 'vitest'
import { describeQueueItem, toPlainText } from '@/utils/queueLabel'

const comm = (o = {}) => ({
  queue_id: 'q', status: 'pending', content: '', summary: '', comm_type: 'info',
  from_minion_name: 'Builder-2428', from_user: false, sender_type: 'minion',
  attachments_count: 0, attachments: [], metadata: {}, ...o,
})

describe('describeQueueItem (issue #2433)', () => {
  it('T1 summary only with attachment', () => {
    const d = describeQueueItem(comm({
      summary: 'sensitive-dark 360 10 phone header', attachments_count: 1,
      attachments: [{ name: 'shot.png' }],
    }))
    expect(d.kind).toBe('comm')
    expect(d.sender).toBe('Builder-2428')
    expect(d.type).toBe('Info')
    expect(d.label).toBe('sensitive-dark 360 10 phone header')
    expect(d.attachmentsCount).toBe(1)
    expect(d.title).toContain('shot.png')
    expect(d.ariaLabel).toContain('1 attachment')
  })

  it('T2 body only', () => {
    const d = describeQueueItem(comm({ content: 'Please **review** <b>this</b>', comm_type: 'task' }))
    expect(d.label).toBe('Please review this')
    expect(d.type).toBe('Task')
  })

  it('T3 neither summary nor body is never blank', () => {
    expect(describeQueueItem(comm()).label).toBe('Info from Builder-2428')
  })

  it('shows a summary that starts the body once', () => {
    const d = describeQueueItem(comm({ summary: 'Build done', content: 'Build done. 3 tests added' }))
    expect(d.label).toBe('Build done. 3 tests added')
  })

  it('T4 keeps schedule, Slack and manual labels', () => {
    const base = { status: 'pending', from_user: true, sender_type: 'user', comm_type: 'system', summary: '' }
    expect(describeQueueItem({ ...base, sender_type: 'schedule', content: 'run', metadata: { schedule_name: 'Nightly' } }).label).toBe('Nightly')
    expect(describeQueueItem({ ...base, content: 'deploy it', metadata: { relay_inbound: { kind: 'instruction' } } }).label).toBe('Slack: deploy it')
    expect(describeQueueItem({ ...base, content: 'Slack monitor: 3 messages', metadata: { relay_inbound: { kind: 'monitor' } } }).label).toBe('Slack monitor: 3 messages')
    const manual = describeQueueItem({ ...base, content: 'hello there', metadata: {} })
    expect(manual.kind).toBe('plain')
    expect(manual.label).toBe('hello there')
  })

  it('items from an older payload (no comm fields) still render their text', () => {
    expect(describeQueueItem({ content: 'legacy', metadata: null }).label).toBe('legacy')
    expect(describeQueueItem({ content: '' }).label).not.toBe('')
  })

  it('user comm with a type, and system sender', () => {
    expect(describeQueueItem(comm({ from_user: true, sender_type: 'user', from_minion_name: null, comm_type: 'task', content: 'x' })).sender).toBe('You')
    expect(describeQueueItem(comm({ sender_type: 'system', from_minion_name: null, content: 'x' })).sender).toBe('System')
  })

  it('truncates to one short line and counts many attachments', () => {
    const d = describeQueueItem(comm({ content: 'a'.repeat(500), attachments_count: 40, attachments: [{ name: 'a' }] }))
    expect(d.label.length).toBeLessThanOrEqual(121)
    expect(d.attachmentsCount).toBe(40)
  })

  it('toPlainText strips markup', () => {
    expect(toPlainText('# T\n\n[link](http://x) <i>y</i>')).toBe('T link y')
  })
})
