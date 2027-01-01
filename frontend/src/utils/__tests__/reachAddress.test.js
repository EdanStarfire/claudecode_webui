import { describe, it, expect } from 'vitest'
import { agentAddress, projectPrefix, slugifyName } from '../reachAddress'

describe('reach addresses (issue #2745)', () => {
  const projects = [
    { project_id: 'p1', name: 'Ops' },
    { project_id: 'p2', name: 'Alerts Team' },
    { project_id: 'p3', name: 'alerts-team' },
  ]

  it('slugifies like the Backend', () => {
    expect(slugifyName('Alerts Team_2')).toBe('alerts-team-2')
    expect(slugifyName(' --Hello, World!-- ')).toBe('hello-world')
  })

  it('uses the project slug, the id when two names collide', () => {
    expect(projectPrefix(projects[0], projects)).toBe('ops')
    expect(projectPrefix(projects[1], projects)).toBe('p2')
  })

  it('builds project/agent', () => {
    expect(agentAddress({ project_id: 'p1', name: 'Triage', slug: 'triage' }, projects)).toBe('ops/triage')
    expect(agentAddress({ project_id: 'p1', name: 'Lead Dev' }, projects)).toBe('ops/lead-dev')
  })
})
