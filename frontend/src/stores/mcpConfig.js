import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../utils/api'

/**
 * MCP Config Store - Manages global MCP server configurations (Issue #676)
 *
 * Handles:
 * - CRUD operations for global MCP server definitions
 * - Loading configs for picker components
 */
export const OAUTH_STATUS = {
  AUTHENTICATED: 'authenticated',
  EXPIRING_SOON: 'expiring_soon',
  EXPIRED: 'expired',
  UNAUTHENTICATED: 'unauthenticated',
}

export const useMcpConfigStore = defineStore('mcpConfig', () => {
  // ========== STATE ==========

  // All configs by ID
  const configs = ref(new Map())

  // Loading state
  const loading = ref(false)

  // ========== GETTERS ==========

  function configList() {
    return Array.from(configs.value.values())
  }

  function getConfig(id) {
    return configs.value.get(id)
  }

  // ========== ACTIONS ==========

  async function fetchConfigs() {
    loading.value = true
    try {
      const data = await api.get('/api/mcp-configs')
      configs.value = new Map()
      for (const config of (data.configs || [])) {
        configs.value.set(config.id, config)
      }
      configs.value = new Map(configs.value)
    } catch (error) {
      console.error('Failed to fetch MCP configs:', error)
    } finally {
      loading.value = false
    }
  }

  // Issue #2400: values of the User-Agent template variables, for the form's preview.
  const userAgentVariables = ref(null)

  async function fetchUserAgentVariables() {
    if (userAgentVariables.value) return userAgentVariables.value
    try {
      userAgentVariables.value = await api.get('/api/mcp-configs/user-agent-variables')
    } catch (error) {
      console.error('Failed to fetch MCP User-Agent variables:', error)
    }
    return userAgentVariables.value
  }

  async function createConfig(configData) {
    try {
      const config = await api.post('/api/mcp-configs', configData)
      configs.value.set(config.id, config)
      configs.value = new Map(configs.value)
      return config
    } catch (error) {
      console.error('Failed to create MCP config:', error)
      throw error
    }
  }

  async function updateConfig(configId, configData) {
    try {
      const config = await api.put(`/api/mcp-configs/${configId}`, configData)
      configs.value.set(config.id, config)
      configs.value = new Map(configs.value)
      // Issue #1799: a cached tools-check result predates this edit — drop it
      // so a stale tool list can't keep rendering as if it were still current.
      if (toolsByConfigId.value.delete(configId)) {
        toolsByConfigId.value = new Map(toolsByConfigId.value)
      }
      return config
    } catch (error) {
      console.error('Failed to update MCP config:', error)
      throw error
    }
  }

  async function deleteConfig(configId) {
    try {
      await api.delete(`/api/mcp-configs/${configId}`)
      configs.value.delete(configId)
      configs.value = new Map(configs.value)
      if (toolsByConfigId.value.delete(configId)) {
        toolsByConfigId.value = new Map(toolsByConfigId.value)
      }
    } catch (error) {
      console.error('Failed to delete MCP config:', error)
      throw error
    }
  }

  async function exportConfigs(ids = null) {
    const body = ids ? { ids } : {}
    return await api.post('/api/mcp-configs/export', body)
  }

  async function importConfigs(servers, dry_run = true) {
    return await api.post('/api/mcp-configs/import', { servers, dry_run })
  }

  // ========== Tool Listing (issue #1799) ==========

  // Per-config tools check result cache: configId → {status, tools, error}
  const toolsByConfigId = ref(new Map())

  // In-flight guard: set of configIds currently being checked. A single scalar
  // can't represent this — checks can legitimately take up to ~35s (broken
  // shared server), so two rows are often in flight at once; a shared scalar
  // would let a second check clobber the first row's spinner/disabled state.
  const checkingToolsIds = ref(new Set())

  async function fetchTools(configId) {
    checkingToolsIds.value = new Set(checkingToolsIds.value).add(configId)
    try {
      const data = await api.get(`/api/mcp-configs/${configId}/tools`)
      toolsByConfigId.value = new Map(toolsByConfigId.value.set(configId, data))
      return data
    } catch (error) {
      const fallback = {
        status: 'failed',
        tools: [],
        error: error?.data?.detail || error.message || 'Failed to check tools',
      }
      toolsByConfigId.value = new Map(toolsByConfigId.value.set(configId, fallback))
      return fallback
    } finally {
      const next = new Set(checkingToolsIds.value)
      next.delete(configId)
      checkingToolsIds.value = next
    }
  }

  // ========== Test Connection for non-shared configs (issue #1800) ==========

  async function testConnect(configId) {
    checkingToolsIds.value = new Set(checkingToolsIds.value).add(configId)
    try {
      const data = await api.post(`/api/mcp-configs/${configId}/test-connect`, {})
      toolsByConfigId.value = new Map(toolsByConfigId.value.set(configId, data))
      return data
    } catch (error) {
      const fallback = {
        status: 'failed',
        stage: null,
        tools: [],
        error: error?.data?.detail || error.message || 'Failed to test connection',
      }
      toolsByConfigId.value = new Map(toolsByConfigId.value.set(configId, fallback))
      return fallback
    } finally {
      const next = new Set(checkingToolsIds.value)
      next.delete(configId)
      checkingToolsIds.value = next
    }
  }

  // ========== OAuth Actions ==========

  // Per-server OAuth status cache: configId → OAUTH_STATUS value
  const oauthStatus = ref(new Map())

  // Issue #1387: pending reconnect map — configId → baseName
  // Set before opening OAuth popup; cleared and acted on in mcp_oauth_complete handler.
  const pendingReconnect = ref(new Map())

  async function fetchOAuthStatus(configId) {
    try {
      const data = await api.get(`/api/mcp-configs/${configId}/oauth/status`)
      oauthStatus.value = new Map(oauthStatus.value.set(configId, data.status))
    } catch {
      oauthStatus.value = new Map(oauthStatus.value.set(configId, OAUTH_STATUS.UNAUTHENTICATED))
    }
  }

  /**
   * Build the redirect_uri for an OAuth flow, honoring a config's custom callback
   * path/port (issue #1789). Falls back to today's exact behavior when neither is set.
   *
   * Deliberately built from protocol + hostname (not window.location.origin) so a custom
   * port override doesn't pick up the browser's *current* port (e.g. the Vite dev port)
   * when the operator's OAuth app is registered against a different port on the same host.
   */
  function buildRedirectUri(config) {
    const protocol = window.location.protocol
    const hostname = window.location.hostname
    const port = config?.oauth_custom_callback_port
    const path = config?.oauth_custom_callback_path || '/oauth/callback'
    const authority = port ? `${hostname}:${port}` : window.location.host
    return `${protocol}//${authority}${path}`
  }

  /**
   * Build the client-ID metadata document URL (draft-ietf-oauth-client-id-metadata-
   * document), always the default origin — deliberately ignoring any custom callback
   * port/path, since the hosted document is global/non-per-config (issue #2231).
   */
  function buildClientMetadataUrl() {
    return `${window.location.protocol}//${window.location.host}/oauth/client-metadata.json`
  }

  async function initiateOAuth(configId) {
    const config = getConfig(configId)
    const redirectUri = buildRedirectUri(config)
    return await api.post(`/api/mcp-configs/${configId}/oauth/initiate`, {
      redirect_uri: redirectUri,
      client_metadata_url: buildClientMetadataUrl(),
    })
  }

  async function disconnectOAuth(configId) {
    await api.post(`/api/mcp-configs/${configId}/oauth/disconnect`, {})
    oauthStatus.value = new Map(oauthStatus.value.set(configId, OAUTH_STATUS.UNAUTHENTICATED))
  }

  async function importOAuthAsSecret(configId, baseName) {
    return await api.post(`/api/mcp-configs/${configId}/oauth/import-as-secret`, { base_name: baseName })
  }

  // Issue #1387: Reconnect flow helpers

  /** Register a pending reconnect before opening the OAuth popup. */
  function startReconnect(configId, baseName) {
    pendingReconnect.value = new Map(pendingReconnect.value.set(configId, baseName))
  }

  /**
   * Complete a pending reconnect by calling import-as-secret with replace=true.
   * Called by the mcp_oauth_complete polling handler when a reconnect is pending.
   * Returns the API result or null if no pending reconnect for this configId.
   */
  async function completeReconnect(configId) {
    const baseName = pendingReconnect.value.get(configId)
    if (!baseName) return null
    const next = new Map(pendingReconnect.value)
    next.delete(configId)
    pendingReconnect.value = next
    return await api.post(
      `/api/mcp-configs/${configId}/oauth/import-as-secret`,
      { base_name: baseName, replace: true }
    )
  }

  return {
    configs,
    loading,
    oauthStatus,
    pendingReconnect,
    toolsByConfigId,
    checkingToolsIds,
    userAgentVariables,
    fetchUserAgentVariables,
    configList,
    getConfig,
    fetchConfigs,
    createConfig,
    updateConfig,
    deleteConfig,
    exportConfigs,
    importConfigs,
    fetchOAuthStatus,
    buildRedirectUri,
    buildClientMetadataUrl,
    initiateOAuth,
    disconnectOAuth,
    importOAuthAsSecret,
    startReconnect,
    completeReconnect,
    fetchTools,
    testConnect,
  }
})
