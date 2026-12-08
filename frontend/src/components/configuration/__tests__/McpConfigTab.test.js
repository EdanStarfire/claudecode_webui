import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import McpConfigTab from '@/components/configuration/McpConfigTab.vue'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.get.mockResolvedValue({ configs: [], secrets: [] })
  apiMock.post.mockResolvedValue({ id: 'cfg-1', name: 'test', type: 'stdio', env: {} })
  apiMock.put.mockResolvedValue({ id: 'cfg-1', name: 'test', type: 'stdio', env: {} })
})

async function flush() {
  await new Promise(r => setTimeout(r, 0))
}

async function openCreateForm() {
  const rendered = renderWithStores(McpConfigTab)
  await flush()
  await fireEvent.click(screen.getByRole('button', { name: '+ Add MCP Server' }))
  return rendered
}

describe('McpConfigTab — discard warning on unsaved env var/header (issue #2072)', () => {
  it('warns naming the key when saving with a pending env var', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), 'API_KEY')
    await fireEvent.update(screen.getByPlaceholderText('value'), 'secret-val')

    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(screen.getByText('API_KEY')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Anyway' })).toBeTruthy()
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('"Save Anyway" saves without the never-committed var and clears the warning', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), 'API_KEY')
    await fireEvent.update(screen.getByPlaceholderText('value'), 'secret-val')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await fireEvent.click(screen.getByRole('button', { name: 'Save Anyway' }))
    await flush()

    expect(apiMock.post).toHaveBeenCalledTimes(1)
    const [, payload] = apiMock.post.mock.calls[0]
    expect(payload.env).toEqual({})
    expect(screen.queryByRole('button', { name: 'Save Anyway' })).toBeFalsy()
  })

  it('"Go Back" dismisses the warning and preserves staging inputs without saving', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), 'API_KEY')
    await fireEvent.update(screen.getByPlaceholderText('value'), 'secret-val')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await fireEvent.click(screen.getByRole('button', { name: 'Go Back' }))

    expect(screen.queryByRole('button', { name: 'Save Anyway' })).toBeFalsy()
    expect(screen.getByPlaceholderText('KEY').value).toBe('API_KEY')
    expect(screen.getByPlaceholderText('value').value).toBe('secret-val')
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('saves immediately with no warning when staging inputs are empty (regression)', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Save Anyway' })).toBeFalsy()
  })

  it('treats a whitespace-only staging key as nothing pending', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), '   ')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Save Anyway' })).toBeFalsy()
  })

  it('still warns when a key is typed but the value is left empty', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), 'API_KEY')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(screen.getByRole('button', { name: 'Save Anyway' })).toBeTruthy()
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('warns naming the header key for an SSE/HTTP server', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByPlaceholderText('Header'), 'Authorization')
    await fireEvent.update(screen.getByPlaceholderText('value'), 'Bearer xyz')

    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(screen.getByText('Authorization')).toBeTruthy()
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('auto-clears a stale warning when the pending var is committed via "+" instead of Go Back', async () => {
    await openCreateForm()
    await fireEvent.update(screen.getByPlaceholderText('KEY'), 'API_KEY')
    await fireEvent.update(screen.getByPlaceholderText('value'), 'secret-val')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(screen.getByRole('button', { name: 'Save Anyway' })).toBeTruthy()

    await fireEvent.click(screen.getByRole('button', { name: '+' }))

    expect(screen.queryByRole('button', { name: 'Save Anyway' })).toBeFalsy()
  })
})

describe('McpConfigTab — Connect/Reconnect error + discovery surfacing (issue #2247)', () => {
  function _oauthConfig(overrides = {}) {
    return {
      id: 'cfg-oauth-1',
      name: 'oauth-server',
      type: 'http',
      url: 'https://example.com/mcp',
      oauth_enabled: true,
      headers: {},
      ...overrides,
    }
  }

  function _mockConfigsAndStatus(config) {
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs') return Promise.resolve({ configs: [config] })
      if (url.includes('/oauth/status')) return Promise.resolve({ status: 'unauthenticated' })
      return Promise.resolve({ secrets: [] })
    })
  }

  it('renders the initiate-500 detail inline on the server entry (AC1/AC4)', async () => {
    const config = _oauthConfig()
    _mockConfigsAndStatus(config)
    const detail =
      "OAuth Dynamic Client Registration failed for MCP server 'oauth-server' and no " +
      "oauth_client_id is configured. Set 'oauth_client_id' in the MCP server config " +
      'to use a pre-registered app.'
    apiMock.post.mockRejectedValueOnce({ data: { detail }, message: 'Request failed' })

    renderWithStores(McpConfigTab)
    await flush()

    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await flush()

    expect(screen.getByText(detail)).toBeTruthy()
  })

  it('clears a stale Connect error on a retry that succeeds', async () => {
    const config = _oauthConfig()
    _mockConfigsAndStatus(config)
    apiMock.post
      .mockRejectedValueOnce({ data: { detail: 'first attempt failed' }, message: 'fail' })
      .mockResolvedValueOnce({ auth_url: 'https://auth.example.com/authorize', discovery: {} })
    vi.spyOn(window, 'open').mockImplementation(() => null)

    renderWithStores(McpConfigTab)
    await flush()

    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await flush()
    expect(screen.getByText('first attempt failed')).toBeTruthy()

    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await flush()

    expect(screen.queryByText('first attempt failed')).toBeFalsy()
  })

  it('renders a discovery summary line when the response carries a notable error key (AC1)', async () => {
    const config = _oauthConfig()
    _mockConfigsAndStatus(config)
    apiMock.post.mockResolvedValueOnce({
      auth_url: 'https://auth.example.com/authorize',
      discovery: {
        mechanism: 'dcr',
        dcr_error: { type: 'Exception', message: 'registration failed, falling back' },
      },
    })
    vi.spyOn(window, 'open').mockImplementation(() => null)

    renderWithStores(McpConfigTab)
    await flush()

    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await flush()

    expect(screen.getByText(/dcr_error: registration failed, falling back/)).toBeTruthy()
  })

  it('renders nothing extra for a clean successful connect (no error keys in discovery)', async () => {
    const config = _oauthConfig()
    _mockConfigsAndStatus(config)
    apiMock.post.mockResolvedValueOnce({
      auth_url: 'https://auth.example.com/authorize',
      discovery: { mechanism: 'dcr' },
    })
    vi.spyOn(window, 'open').mockImplementation(() => null)

    renderWithStores(McpConfigTab)
    await flush()

    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await flush()

    expect(screen.queryByText(/mechanism:/)).toBeFalsy()
  })

  it('still shows the needs-auth hint when the tools response carries the new expires_at field (AC2 regression)', async () => {
    const config = { id: 'cfg-shared-1', name: 'shared-server', type: 'http', url: 'https://example.com/mcp', shared_connection: true, oauth_enabled: false, headers: {} }
    _mockConfigsAndStatus(config)
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs') return Promise.resolve({ configs: [config] })
      if (url.includes('/tools')) {
        return Promise.resolve({ status: 'needs-auth', tools: [], error: null, expires_at: 12345 })
      }
      return Promise.resolve({ secrets: [] })
    })

    renderWithStores(McpConfigTab)
    await flush()

    await fireEvent.click(screen.getByRole('button', { name: 'Show tools' }))
    await flush()

    expect(screen.getByText('No stored OAuth token — connect above, then check again.')).toBeTruthy()
  })
})

describe('McpConfigTab — oauth_resource override (issue #2388)', () => {
  it('renders in the Pre-registered OAuth App block, saves the trimmed value', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    const input = screen.getByTestId('oauth-resource-input')
    expect(input.closest('.oauth-section').textContent).toContain('Pre-registered OAuth App')

    await fireEvent.update(input, '  https://gateway.example/api  ')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post.mock.calls[0][1].oauth_resource).toBe('https://gateway.example/api')
  })

  it('sends null when empty', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post.mock.calls[0][1].oauth_resource).toBeNull()
  })

  it('loads the stored value when editing', async () => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs') {
        return Promise.resolve({
          configs: [{
            id: 'cfg-r', name: 'gw', type: 'http', url: 'https://example.com/mcp',
            oauth_enabled: true, headers: {}, oauth_resource: 'https://gateway.example/api',
          }],
        })
      }
      if (url.includes('/oauth/status')) return Promise.resolve({ status: 'unauthenticated' })
      return Promise.resolve({ secrets: [] })
    })
    renderWithStores(McpConfigTab)
    await flush()
    await fireEvent.click(screen.getByTitle('Edit'))

    expect(screen.getByTestId('oauth-resource-input').value).toBe('https://gateway.example/api')
  })
})

describe('McpConfigTab — additional redirect URIs (issue #2399)', () => {
  it('renders its own block with the pre-registered and CIMD notes', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    const input = screen.getByTestId('oauth-additional-redirects-input')
    const block = input.closest('.oauth-section')
    expect(block.textContent).toContain('Additional Redirect URIs')
    expect(block.textContent).toContain('register these at the provider yourself')
    expect(block.textContent).toContain('CIMD')
    expect(screen.getByTestId('oauth-default-redirect').textContent).toContain('/oauth/callback')
  })

  it('saves a trimmed, blank-dropped array', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(
      screen.getByTestId('oauth-additional-redirects-input'),
      '  https://a.example/cb \n\n   \r\nhttp://localhost:9000/cb\n'
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post.mock.calls[0][1].oauth_additional_redirect_uris).toEqual([
      'https://a.example/cb',
      'http://localhost:9000/cb',
    ])
  })

  it('sends [] when empty', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(apiMock.post.mock.calls[0][1].oauth_additional_redirect_uris).toEqual([])
  })

  it('loads the stored list one per line when editing', async () => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs') {
        return Promise.resolve({
          configs: [{
            id: 'cfg-r', name: 'gw', type: 'http', url: 'https://example.com/mcp',
            oauth_enabled: true, headers: {},
            oauth_additional_redirect_uris: ['https://a.example/cb', 'https://b.example/cb'],
          }],
        })
      }
      if (url.includes('/oauth/status')) return Promise.resolve({ status: 'unauthenticated' })
      return Promise.resolve({ secrets: [] })
    })
    renderWithStores(McpConfigTab)
    await flush()
    await fireEvent.click(screen.getByTitle('Edit'))

    expect(screen.getByTestId('oauth-additional-redirects-input').value).toBe(
      'https://a.example/cb\nhttps://b.example/cb'
    )
  })

  it('shows the server 400 detail in the form error', async () => {
    apiMock.post.mockRejectedValue(Object.assign(new Error('Invalid redirect URI: bad'), { status: 400 }))
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByTestId('oauth-additional-redirects-input'), 'bad')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(screen.getByText(/Invalid redirect URI: bad/)).toBeTruthy()
  })
})

describe('McpConfigTab — per-server User-Agent (issue #2400)', () => {
  const VARS = { claude_code_version: '2.1.309', webui_version: '1.6.0', max_length: 512, variables: [] }

  beforeEach(() => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs/user-agent-variables') return Promise.resolve(VARS)
      return Promise.resolve({ configs: [], secrets: [] })
    })
  })

  it('is hidden for stdio and shown for sse/http', async () => {
    await openCreateForm()
    expect(screen.queryByTestId('mcp-user-agent-input')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    expect(screen.getByTestId('mcp-user-agent-input')).toBeTruthy()
    expect(screen.getByTestId('mcp-user-agent-help').textContent).toMatch(/shared connections/)
    expect(screen.getByTestId('mcp-user-agent-nonshared')).toBeTruthy()
  })

  it('previews the resolved value and sends it trimmed; null when empty', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByPlaceholderText('https://...'), 'https://example.com/mcp')
    await fireEvent.update(screen.getByTestId('mcp-user-agent-input'), '  claude-cli/{claude_code_version} (webui)  ')
    expect(screen.getByTestId('mcp-user-agent-preview').textContent).toContain('claude-cli/2.1.309 (webui)')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()
    expect(apiMock.post.mock.calls[0][1].user_agent).toBe('claude-cli/{claude_code_version} (webui)')
  })

  it('sends null when the field is empty', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByPlaceholderText('https://...'), 'https://example.com/mcp')
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()
    expect(apiMock.post.mock.calls[0][1].user_agent).toBeNull()
  })

  it('blocks save on an unknown variable', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByTestId('mcp-user-agent-input'), 'x/{nope}')
    expect(screen.getByTestId('mcp-user-agent-error').textContent).toMatch(/Unknown variable \{nope\}/)
    expect(screen.queryByTestId('mcp-user-agent-preview')).toBeNull()
    expect(screen.getByRole('button', { name: 'Create' }).disabled).toBe(true)
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('warns only when both a User-Agent header and the setting exist', async () => {
    await openCreateForm()
    await fireEvent.click(screen.getByRole('button', { name: 'SSE' }))
    await fireEvent.update(screen.getByPlaceholderText('Header'), 'user-agent')
    const valueInputs = screen.getAllByPlaceholderText('value')
    await fireEvent.update(valueInputs[valueInputs.length - 1], 'X')
    await fireEvent.click(screen.getByRole('button', { name: '+' }))
    expect(screen.queryByTestId('mcp-user-agent-warning')).toBeNull()
    await fireEvent.update(screen.getByTestId('mcp-user-agent-input'), 'Mine/1')
    expect(screen.getByTestId('mcp-user-agent-warning')).toBeTruthy()
  })

  it('loads the stored value when editing; shared connection hides the non-shared note', async () => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/api/mcp-configs') {
        return Promise.resolve({
          configs: [{ id: 'c', name: 'gw', type: 'http', url: 'https://example.com/mcp', headers: {},
            shared_connection: true, user_agent: 'Org/{webui_version}' }],
        })
      }
      if (url === '/api/mcp-configs/user-agent-variables') return Promise.resolve(VARS)
      return Promise.resolve({ secrets: [] })
    })
    renderWithStores(McpConfigTab)
    await flush()
    await fireEvent.click(screen.getByTitle('Edit'))
    expect(screen.getByTestId('mcp-user-agent-input').value).toBe('Org/{webui_version}')
    expect(screen.getByTestId('mcp-user-agent-preview').textContent).toContain('Org/1.6.0')
    expect(screen.queryByTestId('mcp-user-agent-nonshared')).toBeNull()
  })
})
