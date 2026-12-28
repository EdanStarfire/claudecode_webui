import { describe, it, expect } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/vue'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import PortfolioTurnHeader from '@/components/portfolio/PortfolioTurnHeader.vue'
import { PERMISSION_MODES } from '@/utils/permissionModes'
import { formatDateTime } from '@/utils/portfolioTurns'

// Issue #2596: a shorter, quieter meta row.
const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'PortfolioTurnHeader.vue'), 'utf8')
const statusBar = readFileSync(path.join(here, '..', '..', 'statusbar', 'SessionStatusBar.vue'), 'utf8')
const mk = (extra = {}) => ({ number: 9, status: 'done', started_at: '2026-01-01T09:01:00Z', ended_at: '2026-01-01T09:05:00Z', duration_s: 240, trigger: 'user', ...extra })
const mount = (turn = mk(), extra = {}) => render(PortfolioTurnHeader, {
  props: { name: 'docs', project: 'CC_WebUI', turn, latest: 9, nowMs: Date.parse('2026-01-01T10:00:00Z'), titleId: 't', headlineId: 'h', modeLabel: 'Accept Edits', modeValue: 'acceptEdits', ...extra },
})
const visibleText = (el) => Array.from(el.children).filter((c) => !c.classList.contains('pf-sr')).map((c) => { const k = c.cloneNode(true); k.querySelectorAll('.pf-durtip').forEach((t) => t.remove()); return k }).map((c) => c.textContent.trim()).join(' | ')

describe('status word (AC1)', () => {
  it.each(['done', 'running'])('%s renders no visible status word but keeps it for screen readers', (status) => {
    const { getByTestId, queryByTestId } = mount(mk({ status, ended_at: null }))
    expect(queryByTestId('turn-status')).toBeNull()
    expect(getByTestId('turn-status-sr').classList.contains('pf-sr')).toBe(true)
    expect(getByTestId('turn-status-sr').textContent).toBe(status === 'done' ? 'Finished' : 'Processing')
  })
  it.each([['error', 'Error'], ['interrupted', 'Interrupted by user'], ['continued', /^Continued in\s*turn 10 ›$/]])('%s keeps its word', (status, text) => {
    expect(mount(mk({ status, continued_in: 10 })).getByTestId('turn-status').textContent).toMatch(text)
  })
  it('continued renders one chip that names and links the turn (issue #2614)', async () => {
    const { getByRole, queryByText, emitted } = mount(mk({ status: 'continued', continued_in: 10 }))
    expect(queryByText(/Go to turn/)).toBeNull()
    await fireEvent.click(getByRole('button', { name: 'Continued in turn 10, go to it' }))
    expect(emitted().jump).toEqual([[10]])
  })
  it('Action needed is unchanged', () => {
    expect(mount(mk({ status: 'waiting_on_you' }), { actionNeeded: 1 }).getByTestId('turn-action-needed').textContent).toContain('Action needed')
  })
})

describe('counter, started-by, time, project (AC2-AC5)', () => {
  it('hides "Turn N of M" and "Started by" visually, keeps them for screen readers', () => {
    const { getByTestId } = mount()
    const meta = getByTestId('turn-meta')
    expect(meta.textContent).toContain('Turn 9 of 9 (latest)')
    expect(meta.textContent).toContain('Started by you')
    expect(visibleText(meta)).not.toMatch(/Turn 9|Started by|Dec|Jan 1/)
  })
  it('shows the run chip only for a reset session', () => {
    const none = mount()
    expect(none.queryByTestId('turn-run')).toBeNull()
    none.unmount()
    const r = mount(mk(), { runText: 'Run 3 · since reset Dec 1' })
    expect(r.getByTestId('turn-run').textContent).toBe('Run 3 · since reset Dec 1')
    expect(r.getByTestId('turn-meta').textContent).toContain('in this run')
    r.unmount()
  })
  it('puts start and end into the duration tooltip, start only for an open turn', () => {
    const d = mount().getByTestId('turn-duration')
    const start = formatDateTime('2026-01-01T09:01:00Z'); const end = formatDateTime('2026-01-01T09:05:00Z')
    expect(d.textContent).toBe('4m')
    expect(d.title).toBe(`Started ${start}, Ended ${end}`)
    expect(d.getAttribute('aria-label')).toBe(`4m. Started ${start}, Ended ${end}`)
    cleanup()
    const open = mount(mk({ status: 'running', ended_at: null })).getByTestId('turn-duration')
    expect(open.title).toBe(`Started ${start}`)
    expect(open.textContent).toContain('so far')
  })
  it('the tooltip is reachable without a mouse: tap/Enter toggles it, blur closes it', async () => {
    const { getByTestId } = mount()
    const tip = () => getByTestId('turn-duration-tip')
    expect(tip().style.display).toBe('none')
    await fireEvent.click(getByTestId('turn-duration'))
    expect(tip().style.display).not.toBe('none')
    expect(getByTestId('turn-duration').getAttribute('aria-describedby')).toBe(tip().id)
    await fireEvent.blur(getByTestId('turn-duration'))
    expect(tip().style.display).toBe('none')
  })
  it('no duration for a turn without one', () => {
    expect(mount(mk({ started_at: null, ended_at: null, duration_s: null })).queryByTestId('turn-duration')).toBeNull()
  })
  it('shows the project without "in"', () => {
    const { getByTestId, container } = mount()
    expect(getByTestId('turn-project').textContent).toBe('CC_WebUI')
    expect(container.querySelector('.pf-tp-proj').textContent).toBe('CC_WebUI')
    cleanup()
    expect(mount(mk(), { project: '' }).queryByTestId('turn-project')).toBeNull()
  })
})

describe('mode control (AC6)', () => {
  it('shows the shared icon and name, with the unchanged accessible name', () => {
    const b = mount().getByTestId('turn-mode')
    expect(b.querySelector('.pf-mode-icon').textContent).toBe('✏️')
    expect(b.querySelector('.pf-mode-name').textContent).toBe('Accept Edits')
    expect(b.textContent).not.toContain('Mode:')
    expect(b.getAttribute('aria-label')).toBe('Permission mode: Accept Edits. Change')
  })
  it.each(PERMISSION_MODES)('uses the status bar icon for $value', ({ value, icon }) => {
    expect(mount(mk(), { modeValue: value, modeLabel: 'x' }).getByTestId('turn-mode').querySelector('.pf-mode-icon').textContent).toBe(icon)
  })
  it('phones (< 768 px) hide the name by CSS, keep a 44 px hit area, and the icon list is shared', () => {
    expect(source).toMatch(/@media \(max-width: 767\.98px\) \{ \.pf-mode-name, \.pf-mode-caret \{ display: none; \}/)
    expect(source).toMatch(/\.pf-modechip::before, \.pf-dur::before \{ content: ''; position: absolute; inset: -8px -6px/)
    expect(statusBar).toContain("from '@/utils/permissionModes'")
    expect(statusBar).not.toContain('acceptEdits: ')
  })
  it('keeps the blocked state', () => {
    const b = mount(mk(), { modeBlocked: 'Session is stopping' }).getByTestId('turn-mode')
    expect(b.disabled).toBe(true)
    expect(b.title).toBe('Session is stopping')
  })
  it('emits mode-picker', async () => {
    const { getByTestId, emitted } = mount()
    await fireEvent.click(getByTestId('turn-mode'))
    expect(emitted()['mode-picker']).toHaveLength(1)
  })
})
