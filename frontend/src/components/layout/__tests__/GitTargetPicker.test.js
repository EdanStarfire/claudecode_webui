// Issue #2457: commit markers and the commit-lookup error state in the restart picker.
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import GitTargetPicker from '../GitTargetPicker.vue'

function makeState(overrides = {}) {
  return {
    loading: false,
    error: null,
    status: { branch: 'main', remote_commit_hash: 'f'.repeat(40), remote_commit_message: 'F',
      commits_behind: 2, remote_fetch_failed: false, has_uncommitted_changes: false },
    showPicker: true,
    branches: [{ name: 'main', is_current: true, is_remote_only: false }],
    branchesLoading: false,
    branchesFetchFailed: false,
    selectedBranch: 'main',
    commits: [],
    commitsLoading: false,
    commitsTruncated: false,
    commitsError: null,
    selectedCommitHash: null,
    hasCustomSelection: false,
    ...overrides
  }
}

const c = (hash, extra = {}) => ({
  hash, short_hash: hash.slice(0, 7), subject: `s-${hash}`, date: '2026-01-01T00:00:00+00:00',
  is_current: false, origin_status: null, ...extra
})

describe('GitTargetPicker commit markers (#2457)', () => {
  it('marks new-on-origin, current and local-only commits', () => {
    const state = makeState({
      commits: [
        c('fff1', { origin_status: 'new_on_origin' }),
        c('eee1', { origin_status: 'new_on_origin' }),
        c('ddd1', { is_current: true }),
        c('ccc1'),
        c('bbb1', { origin_status: 'local_only' })
      ]
    })
    const w = mount(GitTargetPicker, { props: { label: 'Backend', state } })
    expect(w.findAll('[data-testid="commit-new"]')).toHaveLength(2)
    expect(w.findAll('[data-testid="commit-current"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="commit-local-only"]')).toHaveLength(1)
  })

  it('shows an error state instead of the commit list on a failed lookup', () => {
    const state = makeState({ commitsError: 'boom', commits: [] })
    const w = mount(GitTargetPicker, { props: { label: 'Backend', state } })
    expect(w.find('[data-testid="commits-error"]').text()).toContain('boom')
    expect(w.find('.commit-list').exists()).toBe(false)
  })
})
