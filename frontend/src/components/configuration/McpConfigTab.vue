<template>
  <div class="mcp-config-tab">
    <p class="text-muted small mb-3">
      Define global MCP server configurations that can be attached to sessions and templates.
      Changes require a session restart to take effect.
    </p>

    <!-- Config list -->
    <div v-if="configStore.configList().length === 0 && !showForm" class="text-center text-muted py-3">
      <span style="font-size: 1.5rem;">&#x1F50C;</span>
      <p class="mt-2 mb-0">No MCP servers configured</p>
    </div>

    <div v-for="config in configStore.configList()" :key="config.id" class="config-item">
      <div class="d-flex align-items-center justify-content-between">
        <div class="d-flex align-items-center gap-2 flex-wrap">
          <span class="badge" :class="config.enabled ? 'bg-success' : 'bg-secondary'">
            {{ config.type }}
          </span>
          <span class="fw-medium">{{ config.name }}</span>
          <span v-if="!config.enabled" class="badge bg-warning text-dark">disabled</span>
          <!-- Issue #2248 (AC4): flag already-stored invalid-URL configs -->
          <span
            v-if="config.url_valid === false"
            class="badge bg-danger"
            :title="config.url_error"
          >
            invalid URL
          </span>
          <!-- OAuth status badge for oauth-enabled HTTP/SSE servers -->
          <span
            v-if="config.oauth_enabled && (config.type === 'http' || config.type === 'sse')"
            class="badge"
            :class="oauthStatusClass(config.id)"
          >
            {{ oauthStatusLabel(config.id) }}
          </span>
          <!-- Issue #1387: vault token health badge for OAuth-imported configs -->
          <span
            v-if="vaultBaseName(config)"
            class="badge vault-health-badge"
            :class="vaultHealthClass(config)"
            :title="vaultHealthTooltip(config)"
          >
            {{ vaultHealthLabel(config) }}
          </span>
        </div>
        <div class="d-flex gap-1 align-items-center">
          <button
            class="btn btn-xs btn-outline-info"
            :disabled="configStore.checkingToolsIds.has(config.id)"
            @click="toggleTools(config)"
            title="Attempt a live connection and list this server's tools"
          >
            {{
              configStore.checkingToolsIds.has(config.id)
                ? '…'
                : (isToolsExpanded(config.id) ? 'Hide tools' : 'Show tools')
            }}
          </button>
          <button
            v-if="vaultBaseName(config)"
            class="btn btn-xs btn-outline-warning"
            :disabled="reconnectingId === config.id"
            @click="reconnectVault(config)"
            title="Re-run OAuth flow and update vault secret in place"
          >
            {{ reconnectingId === config.id ? '…' : 'Reconnect' }}
          </button>
          <!-- OAuth Connect/Disconnect buttons -->
          <template v-if="config.oauth_enabled && (config.type === 'http' || config.type === 'sse')">
            <button
              v-if="oauthStatusFor(config.id) !== OAUTH_STATUS.AUTHENTICATED && oauthStatusFor(config.id) !== OAUTH_STATUS.EXPIRING_SOON"
              class="btn btn-xs btn-outline-success"
              :disabled="connectingId === config.id"
              @click="connectOAuth(config)"
              title="Connect via OAuth 2.1"
            >
              {{ connectingId === config.id ? '…' : 'Connect' }}
            </button>
            <template v-else>
              <button
                class="btn btn-xs btn-outline-info"
                :disabled="importingId === config.id"
                @click="openImportModal(config)"
                title="Import OAuth tokens to vault as proxy-injectable secret"
              >
                {{ importingId === config.id ? '…' : 'Import as Proxy Secret' }}
              </button>
              <button
                class="btn btn-xs btn-outline-secondary"
                :disabled="disconnectingId === config.id"
                @click="disconnectOAuth(config)"
                title="Disconnect OAuth"
              >
                {{ disconnectingId === config.id ? '…' : 'Disconnect' }}
              </button>
            </template>
          </template>
          <button class="btn btn-sm btn-outline-secondary config-action-btn" @click="copyServer(config)" :title="copiedId === config.id ? 'Copied!' : 'Copy JSON'">
            {{ copiedId === config.id ? '✓' : '⎘' }}
          </button>
          <button class="btn btn-sm btn-outline-primary config-action-btn" @click="editConfig(config)" title="Edit">&#9998;</button>
          <button class="btn btn-sm btn-outline-danger config-action-btn" @click="confirmDelete(config)" title="Delete">&times;</button>
        </div>
      </div>
      <div class="small text-muted mt-1">
        <span v-if="config.type === 'stdio'">{{ config.command }} {{ (config.args || []).join(' ') }}</span>
        <span v-else>{{ config.url }}</span>
      </div>

      <!-- Connect/Reconnect/Disconnect error + discovery summary (issues #2247, #2248) -->
      <div v-if="connectFeedback.get(config.id)?.error" class="alert alert-danger py-1 small mb-2 mt-1">
        {{ connectFeedback.get(config.id).error }}
      </div>
      <div v-if="connectFeedback.get(config.id)?.discovery" class="small text-muted mt-1">
        {{ connectFeedback.get(config.id).discovery }}
      </div>

      <!-- Show tools result panel (issue #1799) -->
      <div v-if="isToolsExpanded(config.id)" class="tools-panel mt-2 p-2 border rounded">
        <div v-if="configStore.checkingToolsIds.has(config.id)" class="small text-muted d-flex align-items-center gap-2">
          <span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
          Checking connection…
        </div>
        <template v-else-if="toolsResultFor(config.id)">
          <div class="d-flex align-items-center gap-2 mb-1">
            <span class="badge" :class="toolsStatusBadgeClass(toolsResultFor(config.id).status)">
              {{ toolsResultFor(config.id).status }}
            </span>
            <span v-if="toolsResultFor(config.id).status === 'needs-auth'" class="small text-muted">
              No stored OAuth token — connect above, then check again.
            </span>
            <span v-if="toolsResultFor(config.id).status === 'disabled'" class="small text-muted">
              Server is disabled.
            </span>
          </div>
          <div v-if="toolsResultFor(config.id).status === 'failed' && toolsResultFor(config.id).error" class="text-danger small mb-1">
            {{ toolsResultFor(config.id).error }}
            <span v-if="toolsResultFor(config.id).stage">({{ toolsResultFor(config.id).stage }})</span>
          </div>
          <McpToolList
            v-if="toolsResultFor(config.id).tools?.length"
            :tools="toolsResultFor(config.id).tools"
          />
          <div v-else-if="toolsResultFor(config.id).status === 'connected'" class="small text-muted">
            Connected — no tools reported.
          </div>
        </template>
      </div>
    </div>

    <!-- Action buttons row -->
    <div class="d-flex gap-2 mt-2 flex-wrap">
      <button
        v-if="!showForm && !showImport"
        class="btn btn-outline-primary btn-sm"
        @click="startCreate"
      >
        + Add MCP Server
      </button>
      <button
        v-if="!showForm && !showImport && configStore.configList().length > 0"
        class="btn btn-outline-secondary btn-sm"
        @click="exportAll"
        :title="exportCopied ? 'Copied to clipboard!' : 'Export all servers as JSON'"
      >
        {{ exportCopied ? '✓ Copied' : '↑ Export All' }}
      </button>
      <button
        v-if="!showForm && !showImport"
        class="btn btn-outline-secondary btn-sm"
        @click="showImport = true"
      >
        ↓ Import
      </button>
    </div>

    <!-- Create/Edit form -->
    <div v-if="showForm" class="config-form mt-2 p-2 border rounded">
      <h6 class="mb-2">{{ editingId ? 'Edit' : 'Add' }} MCP Server</h6>

      <div class="mb-2">
        <label class="form-label">Name</label>
        <input type="text" class="form-control form-control-sm" v-model="form.name" placeholder="e.g., Sentry" />
      </div>

      <div class="mb-2">
        <label class="form-label">Type</label>
        <div class="model-btn-group">
          <button
            type="button"
            class="model-btn"
            :class="{ active: form.type === 'stdio' }"
            @click="form.type = 'stdio'"
          >STDIO</button>
          <button
            type="button"
            class="model-btn"
            :class="{ active: form.type === 'sse' }"
            @click="form.type = 'sse'"
          >SSE</button>
          <button
            type="button"
            class="model-btn"
            :class="{ active: form.type === 'http' }"
            @click="form.type = 'http'"
          >HTTP</button>
        </div>
      </div>

      <!-- stdio fields -->
      <template v-if="form.type === 'stdio'">
        <div class="mb-2">
          <label class="form-label">Command</label>
          <input type="text" class="form-control form-control-sm" v-model="form.command" placeholder="e.g., npx" />
        </div>
        <div class="mb-2">
          <label class="form-label">Arguments</label>
          <input
            type="text"
            class="form-control form-control-sm"
            v-model="rawArgs"
            placeholder="e.g., -y @sentry/mcp-server"
          />
        </div>
        <div class="mb-2">
          <label class="form-label">Environment Variables</label>
          <div v-for="(val, key) in form.env" :key="key" class="d-flex gap-1 mb-1">
            <input type="text" class="form-control form-control-sm" :value="key" disabled style="flex: 1;" />
            <input
              type="text"
              class="form-control form-control-sm"
              :value="val"
              @input="form.env[key] = $event.target.value"
              style="flex: 2;"
            />
            <button class="btn btn-sm btn-outline-danger py-0 px-1" @click="removeEnvVar(key)">&times;</button>
          </div>
          <div class="d-flex gap-1">
            <input type="text" class="form-control form-control-sm" v-model="newEnvKey" placeholder="KEY" style="flex: 1;" />
            <input type="text" class="form-control form-control-sm" v-model="newEnvVal" placeholder="value" style="flex: 2;" />
            <button class="btn btn-sm btn-outline-primary py-0 px-1" @click="addEnvVar" :disabled="!newEnvKey.trim()">
              +
            </button>
          </div>
        </div>
      </template>

      <!-- sse/http fields -->
      <template v-else>
        <div class="mb-2">
          <label class="form-label">URL</label>
          <input
            type="text"
            class="form-control form-control-sm"
            :class="{ 'is-invalid': urlFieldInvalid }"
            v-model="form.url"
            placeholder="https://..."
          />
          <div v-if="urlFieldInvalid" class="invalid-feedback">{{ formError }}</div>
        </div>
        <div class="mb-2">
          <label class="form-label">Headers</label>
          <div v-for="(val, key) in form.headers" :key="key" class="d-flex gap-1 mb-1">
            <input type="text" class="form-control form-control-sm" :value="key" disabled style="flex: 1;" />
            <input
              type="text"
              class="form-control form-control-sm"
              :value="val"
              @input="form.headers[key] = $event.target.value"
              style="flex: 2;"
            />
            <button class="btn btn-sm btn-outline-danger py-0 px-1" @click="removeHeader(key)">&times;</button>
          </div>
          <div class="d-flex gap-1">
            <input type="text" class="form-control form-control-sm" v-model="newHeaderKey" placeholder="Header" style="flex: 1;" />
            <input type="text" class="form-control form-control-sm" v-model="newHeaderVal" placeholder="value" style="flex: 2;" />
            <button class="btn btn-sm btn-outline-primary py-0 px-1" @click="addHeader" :disabled="!newHeaderKey.trim()">
              +
            </button>
          </div>
          <div class="form-text small text-muted mt-1">
            Tip: use <code>${secret:&lt;name&gt;}</code> in a header value to inject an
            assigned secret via the proxy. The secret must be assigned to the session
            and <code>docker_proxy_enabled</code> must be on. Use the <em>generic</em>
            secret type for literal substitution (other types replace the entire header value).
          </div>
        </div>

        <div class="mb-2">
          <label class="form-label" for="mcp-user-agent">User-Agent</label>
          <input
            id="mcp-user-agent"
            type="text"
            class="form-control form-control-sm"
            :class="{ 'is-invalid': !!userAgentError }"
            data-testid="mcp-user-agent-input"
            v-model="form.user_agent"
            :maxlength="MAX_USER_AGENT_LENGTH"
            placeholder="claude-cli/{claude_code_version} (webui)"
          />
          <div v-if="userAgentError" class="invalid-feedback" data-testid="mcp-user-agent-error">{{ userAgentError }}</div>
          <div v-if="userAgentPreview && !userAgentError" class="form-text small mt-1" data-testid="mcp-user-agent-preview">
            Sent as: <code class="text-break">{{ userAgentPreview }}</code>
          </div>
          <div v-if="userAgentHeaderConflict" class="alert alert-warning py-1 small mt-1 mb-0" data-testid="mcp-user-agent-warning">
            A <code>User-Agent</code> header is also configured above; this setting overrides it.
          </div>
          <div class="form-text small text-muted mt-1" data-testid="mcp-user-agent-help">
            Applies to the Backend's own requests to this server: shared connections, test/discovery
            connections and OAuth requests. Sessions' own CLI connections always send the CLI's
            User-Agent. A change applies to new connections and OAuth requests; an already-open
            shared connection keeps its previous value until it reconnects.
            Variables: <code>{claude_code_version}</code> (the Claude Code CLI version the Backend
            launches sessions with by default, the SDK's bundled CLI{{ cliVersionHint }}; a session
            using a custom CLI path or a Docker image CLI may report a different version) and
            <code>{webui_version}</code> (this WebUI's version). Braces are reserved; secrets
            (<code>${secret:&hellip;}</code>) are not supported.
          </div>
          <div v-if="!form.shared_connection" class="form-text small text-muted" data-testid="mcp-user-agent-nonshared">
            This server is not a shared connection: the value affects only its test/discovery and
            OAuth requests, not the tools your sessions call.
          </div>
        </div>

        <!-- OAuth 2.1 section (HTTP/SSE only) -->
        <div class="mb-2 border rounded p-2 oauth-section">
          <div class="form-check mb-1">
            <input class="form-check-input" type="checkbox" id="mcp-oauth-enabled" v-model="form.oauth_enabled" />
            <label class="form-check-label fw-medium" for="mcp-oauth-enabled">Enable OAuth 2.1</label>
          </div>
          <p class="text-muted small mb-1" style="padding-left: 1.5rem;">
            Uses PKCE + Dynamic Client Registration. Connect after saving.
          </p>
          <div v-if="form.oauth_enabled" class="mt-1" style="padding-left: 1.5rem;">
            <label class="form-label mb-0">Scopes <span class="text-muted">(optional)</span></label>
            <input
              type="text"
              class="form-control form-control-sm"
              v-model="form.oauth_scope"
              placeholder="e.g., read write"
            />
          </div>
        </div>

        <!-- Pre-registered OAuth App (HTTP/SSE only) -->
        <div class="mb-2 border rounded p-2 oauth-section">
          <div class="fw-medium mb-1">Pre-registered OAuth App <span class="text-muted fw-normal">(optional)</span></div>
          <p class="text-muted small mb-1" style="padding-left: 0;">
            For MCP servers that require a pre-registered OAuth application (e.g. Slack MCP).
          </p>
          <div class="mb-1">
            <label class="form-label mb-0">Client ID</label>
            <input
              type="text"
              class="form-control form-control-sm"
              v-model="form.oauth_client_id"
              placeholder="e.g., 1601185624273.8899143856786"
            />
          </div>
          <div class="mb-1">
            <label class="form-label mb-0">Client Secret <span class="text-muted fw-normal">(confidential clients only, e.g. Google)</span></label>
            <input
              type="text"
              class="form-control form-control-sm"
              v-model="form.oauth_client_secret"
              placeholder="${secret:my-google-client-secret}"
            />
          </div>
          <div class="mb-1">
            <label class="form-label mb-0">Resource indicator override <span class="text-muted fw-normal">(optional)</span></label>
            <input
              type="text"
              class="form-control form-control-sm"
              v-model="form.oauth_resource"
              placeholder="https://mcp.example.com/"
              data-testid="oauth-resource-input"
            />
            <div class="form-text">Only needed when the server publishes a resource that does not cover its URL.</div>
          </div>
          <div>
            <label class="form-label mb-0">Callback Port</label>
            <input
              type="number"
              class="form-control form-control-sm"
              v-model.number="form.oauth_callback_port"
              placeholder="e.g., 3118"
              min="1"
              max="65535"
            />
          </div>
        </div>

        <!-- Additional OAuth redirect URIs (issue #2399) -->
        <div class="mb-2 border rounded p-2 oauth-section">
          <div class="fw-medium mb-1">Additional Redirect URIs <span class="text-muted fw-normal">(optional)</span></div>
          <textarea
            class="form-control form-control-sm"
            rows="3"
            v-model="form.oauth_additional_redirect_uris"
            placeholder="https://webui.example.com/oauth/callback"
            data-testid="oauth-additional-redirects-input"
          ></textarea>
          <div class="form-text">
            One per line, <code>https</code> or <code>http</code> on loopback only. They are registered
            together with the callback used for login, so one client works from several addresses.
            Login always returns to this WebUI's default callback (or the custom callback below), never
            to these. For a pre-registered Client ID, register these at the provider yourself; they are
            not registered automatically. Does not change the Client ID Metadata Document (CIMD), which
            stays global.
          </div>
          <div class="form-text" data-testid="oauth-default-redirect">
            This WebUI's callback from this address: <code>{{ defaultRedirectUri }}</code> (always registered)
          </div>
        </div>

        <!-- Custom web OAuth callback path/port (issue #1789) — Shared MCP servers only -->
        <div v-if="form.shared_connection" class="mb-2 border rounded p-2 oauth-section">
          <div class="fw-medium mb-1">Custom Callback (Web OAuth) <span class="text-muted fw-normal">(optional)</span></div>
          <p class="text-muted small mb-1">
            Overrides where this server's OAuth provider redirects back to <em>this WebUI</em> —
            use when the provider's app registration requires a specific callback path or port.
            Distinct from the "Callback Port" above, which is unrelated CLI-managed OAuth passthrough.
          </p>
          <div class="mb-1">
            <label class="form-label mb-0">Custom callback path</label>
            <input
              type="text"
              class="form-control form-control-sm"
              v-model="form.oauth_custom_callback_path"
              placeholder="e.g., /callback (default: /oauth/callback)"
            />
          </div>
          <div>
            <label class="form-label mb-0">Custom callback port (web OAuth)</label>
            <input
              type="number"
              class="form-control form-control-sm"
              v-model.number="form.oauth_custom_callback_port"
              placeholder="e.g., 8765 (default: this server's own port)"
              min="1"
              max="65535"
            />
          </div>
        </div>
      </template>

      <div class="form-check mb-2">
        <input class="form-check-input" type="checkbox" id="mcp-enabled" v-model="form.enabled" />
        <label class="form-check-label" for="mcp-enabled">Enabled</label>
      </div>

      <div class="form-check mb-2">
        <input class="form-check-input" type="checkbox" id="mcp-shared-connection" v-model="form.shared_connection" />
        <label class="form-check-label" for="mcp-shared-connection">
          Shared connection
          <span class="text-muted small ms-1">— WebUI keeps one upstream connection; all sessions share it</span>
        </label>
      </div>

      <div v-if="pendingDiscardWarning" class="alert alert-warning py-2 small mb-2">
        You have an unsaved {{ form.type === 'stdio' ? 'environment variable' : 'header' }}
        "<strong>{{ pendingStagingKey() }}</strong>" that hasn't been added with the
        <code>+</code> button. Saving now will discard it.
        <div class="d-flex gap-2 mt-2">
          <button class="btn btn-warning btn-sm" @click="confirmSaveAnyway">Save Anyway</button>
          <button class="btn btn-outline-secondary btn-sm" @click="cancelDiscardWarning">Go Back</button>
        </div>
      </div>

      <div v-if="formError && !urlFieldInvalid" class="alert alert-danger py-1 small mb-2">{{ formError }}</div>

      <div class="d-flex gap-2">
        <button class="btn btn-primary btn-sm" @click="saveForm" :disabled="saving || (form.type !== 'stdio' && !!userAgentError)">
          {{ saving ? 'Saving...' : (editingId ? 'Update' : 'Create') }}
        </button>
        <button class="btn btn-secondary btn-sm" @click="cancelForm">Cancel</button>
      </div>
    </div>

    <!-- Import panel -->
    <div v-if="showImport" class="config-form mt-2 p-2 border rounded">
      <h6 class="mb-2">Import MCP Servers</h6>
      <p class="text-muted small mb-2">
        Paste a JSON object with server names as keys (standard <code>mcpServers</code> format).
        New servers will be added; existing servers (matched by name) will be updated.
      </p>

      <!-- Paste area (only shown before preview) -->
      <template v-if="!importPreview">
        <div class="mb-2">
          <label class="form-label">JSON Configuration</label>
          <textarea
            class="form-control form-control-sm font-monospace"
            v-model="importJson"
            rows="6"
            placeholder='{"my-server": {"type": "stdio", "command": "npx", "args": ["-y", "@my/mcp"]}}'
          ></textarea>
        </div>
        <div v-if="importError" class="alert alert-danger py-1 small mb-2">{{ importError }}</div>
        <div class="d-flex gap-2">
          <button class="btn btn-primary btn-sm" @click="previewImport" :disabled="saving || !importJson.trim()">
            {{ saving ? 'Validating...' : 'Preview Import' }}
          </button>
          <button class="btn btn-secondary btn-sm" @click="cancelImport">Cancel</button>
        </div>
      </template>

      <!-- Preview results -->
      <template v-else>
        <div class="mb-2">
          <div class="d-flex gap-3 small mb-2">
            <span class="text-success">+ {{ importPreview.summary.create }} to add</span>
            <span class="text-warning">~ {{ importPreview.summary.update }} to update</span>
            <span v-if="importPreview.summary.skip > 0" class="text-danger">✗ {{ importPreview.summary.skip }} skipped</span>
          </div>
          <div v-for="item in importPreview.preview" :key="item.name" class="preview-item small">
            <span
              class="badge me-1"
              :class="{
                'bg-success': item.action === 'create',
                'bg-warning text-dark': item.action === 'update',
                'bg-danger': item.action === 'skip',
              }"
            >{{ item.action }}</span>
            <span class="fw-medium">{{ item.name || '(unnamed)' }}</span>
            <span v-if="item.reason" class="text-muted ms-1">— {{ item.reason }}</span>
          </div>
        </div>
        <div v-if="importError" class="alert alert-danger py-1 small mb-2">{{ importError }}</div>
        <div v-if="importSuccess" class="alert alert-success py-1 small mb-2">{{ importSuccess }}</div>
        <div class="d-flex gap-2">
          <button
            class="btn btn-primary btn-sm"
            @click="commitImport"
            :disabled="saving || importPreview.summary.create + importPreview.summary.update === 0"
          >
            {{ saving ? 'Importing...' : `Import ${importPreview.summary.create + importPreview.summary.update} Server(s)` }}
          </button>
          <button class="btn btn-outline-secondary btn-sm" @click="importPreview = null">Back</button>
          <button class="btn btn-secondary btn-sm" @click="cancelImport">Cancel</button>
        </div>
      </template>
    </div>

    <!-- Delete confirmation -->
    <div v-if="deletingConfig" class="mt-2 p-2 border border-danger rounded">
      <p class="small mb-2">Delete <strong>{{ deletingConfig.name }}</strong>? Sessions using this server will no longer have it on next restart.</p>
      <div class="d-flex gap-2">
        <button class="btn btn-danger btn-sm" @click="doDelete" :disabled="saving">Delete</button>
        <button class="btn btn-secondary btn-sm" @click="deletingConfig = null">Cancel</button>
      </div>
    </div>

    <!-- Import as Proxy Secret modal -->
    <div v-if="oauthImportConfig" class="mt-2 p-2 border border-info rounded">
      <h6 class="mb-2">Import as Proxy Secret</h6>
      <p class="text-muted small mb-2">
        Creates vault secrets from the stored OAuth tokens for <strong>{{ oauthImportConfig.name }}</strong>.
        The <code>Authorization</code> header will be set to <code>${secret:&lt;base_name&gt;}</code>.
      </p>
      <div class="mb-2">
        <label class="form-label mb-1">Secret base name</label>
        <input
          type="text"
          class="form-control form-control-sm font-monospace"
          :class="{ 'is-invalid': oauthImportNameError }"
          v-model="oauthImportBaseName"
          @input="validateImportName"
          placeholder="e.g. jira_oauth"
        />
        <div v-if="oauthImportNameError" class="invalid-feedback">{{ oauthImportNameError }}</div>
        <div class="form-text small text-muted">
          Must match <code>^[a-z0-9][a-z0-9_-]{0,62}$</code>
        </div>
      </div>
      <div v-if="oauthImportError" class="alert alert-danger py-1 small mb-2">{{ oauthImportError }}</div>
      <div v-if="oauthImportWarning" class="alert alert-warning py-1 small mb-2">{{ oauthImportWarning }}</div>
      <div class="d-flex gap-2">
        <button
          class="btn btn-info btn-sm"
          @click="doImport"
          :disabled="importingId !== null || !!oauthImportNameError || !oauthImportBaseName.trim()"
        >
          {{ importingId ? 'Importing…' : 'Import' }}
        </button>
        <button class="btn btn-secondary btn-sm" @click="cancelImportModal">Cancel</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted } from 'vue'
import { useMcpConfigStore, OAUTH_STATUS } from '@/stores/mcpConfig'
import { useSecretsStore } from '@/stores/secrets'
import McpToolList from '@/components/session/McpToolList.vue'
import {
  MAX_USER_AGENT_LENGTH,
  validateUserAgent,
  resolveUserAgent,
  hasUserAgentHeader,
} from '@/utils/mcpUserAgent'

const configStore = useMcpConfigStore()
const secretsStore = useSecretsStore()

const showForm = ref(false)
const editingId = ref(null)
const saving = ref(false)
const formError = ref(null)
const deletingConfig = ref(null)
// Tracks only "did the user try to save while something was pending" — actual
// visibility is derived below so it self-clears if the pending key is resolved
// any other way (clicking "+", switching the STDIO/SSE/HTTP type) while open.
const saveBlockedByPending = ref(false)

const form = reactive({
  name: '',
  type: 'stdio',
  command: '',
  args: [],
  env: {},
  url: '',
  headers: {},
  enabled: true,
  shared_connection: false,
  oauth_enabled: false,
  oauth_scope: '',
  oauth_client_id: '',
  oauth_client_secret: '',
  oauth_resource: '',
  oauth_callback_port: null,
  oauth_custom_callback_path: '',
  oauth_custom_callback_port: null,
  oauth_additional_redirect_uris: '',
  user_agent: '',
})

// Issue #2400: User-Agent field helpers (the Backend validates authoritatively).
const userAgentError = computed(() => validateUserAgent(form.user_agent))
const userAgentPreview = computed(() =>
  form.user_agent.trim() ? resolveUserAgent(form.user_agent, configStore.userAgentVariables) : ''
)
const userAgentHeaderConflict = computed(
  () => !!form.user_agent.trim() && hasUserAgentHeader(form.headers)
)
const cliVersionHint = computed(() => {
  const v = configStore.userAgentVariables?.claude_code_version
  return v ? `, currently ${v}` : ''
})

// Issue #2248 (AC2): anchor the generic save-error banner to the URL field
// specifically when the current type is sse/http AND the message is actually
// about the URL — every backend URL-validation message contains "URL", while
// unrelated ValueErrors (name-uniqueness, custom-callback conflicts) never do,
// so checking type alone would mis-attribute those to this field.
// Issue #2399: the callback the OAuth flow itself uses from this address (always registered).
const defaultRedirectUri = computed(() =>
  configStore.buildRedirectUri({
    oauth_custom_callback_port: form.shared_connection ? form.oauth_custom_callback_port : null,
    oauth_custom_callback_path: form.shared_connection ? form.oauth_custom_callback_path : null,
  })
)

const urlFieldInvalid = computed(() => {
  return !!formError.value
    && (form.type === 'sse' || form.type === 'http')
    && /url/i.test(formError.value)
})

const rawArgs = ref('')
const newEnvKey = ref('')
const newEnvVal = ref('')
const newHeaderKey = ref('')
const newHeaderVal = ref('')

// Export state
const copiedId = ref(null)
const exportCopied = ref(false)

// Import state
const showImport = ref(false)
const importJson = ref('')
const importError = ref(null)
const importSuccess = ref(null)
const importPreview = ref(null)

// OAuth state
const connectingId = ref(null)
const disconnectingId = ref(null)
const importingId = ref(null)
const reconnectingId = ref(null)  // Issue #1387: tracks in-progress Reconnect
// Issue #2247: per-config Connect/Reconnect/Disconnect failure detail + discovery
// summary, so errors for different servers don't collide and a retry clears the
// stale message. Map value shape: {error: string|null, discovery: string|null}.
const connectFeedback = ref(new Map())

function clearConnectFeedback(configId) {
  if (connectFeedback.value.has(configId)) {
    const next = new Map(connectFeedback.value)
    next.delete(configId)
    connectFeedback.value = next
  }
}

function setConnectError(configId, message) {
  connectFeedback.value = new Map(connectFeedback.value.set(configId, { error: message, discovery: null }))
}

function setConnectDiscovery(configId, summary) {
  connectFeedback.value = new Map(connectFeedback.value.set(configId, { error: null, discovery: summary }))
}

// Issue #2247 (AC1): surface a discovery summary only when it carries something
// interesting — the common clean-success case has no *_error keys, so nothing renders.
function discoverySummaryText(discovery) {
  if (!discovery) return null
  const errorKeys = Object.keys(discovery).filter((k) => k.endsWith('_error'))
  if (errorKeys.length === 0) return null
  const parts = []
  if (discovery.mechanism) parts.push(`mechanism: ${discovery.mechanism}`)
  if (discovery.origin) parts.push(`origin: ${discovery.origin}`)
  for (const key of errorKeys) {
    const err = discovery[key]
    parts.push(`${key}: ${err?.message || err}`)
  }
  return parts.join(', ')
}

// Show tools state (issue #1799)
const expandedToolsIds = ref(new Set())

function isToolsExpanded(configId) {
  return expandedToolsIds.value.has(configId)
}

function toolsResultFor(configId) {
  return configStore.toolsByConfigId.get(configId)
}

const _TOOLS_STATUS_BADGE_CLASS = {
  connected: 'bg-success',
  failed: 'bg-danger',
  disabled: 'bg-secondary',
  'needs-auth': 'bg-needs-auth',
}

function toolsStatusBadgeClass(status) {
  return _TOOLS_STATUS_BADGE_CLASS[status] || 'bg-secondary'
}

async function toggleTools(config) {
  if (expandedToolsIds.value.has(config.id)) {
    expandedToolsIds.value.delete(config.id)
    expandedToolsIds.value = new Set(expandedToolsIds.value)
    return
  }
  expandedToolsIds.value.add(config.id)
  expandedToolsIds.value = new Set(expandedToolsIds.value)
  if (config.shared_connection) {
    await configStore.fetchTools(config.id)
  } else {
    await configStore.testConnect(config.id)
  }
}

// OAuth import-as-secret modal state
const oauthImportConfig = ref(null)
const oauthImportBaseName = ref('')
const oauthImportNameError = ref(null)
const oauthImportError = ref(null)
const oauthImportWarning = ref(null)

const _IMPORT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/

function _slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 64)
}

function validateImportName() {
  const v = oauthImportBaseName.value.trim()
  if (!v) {
    oauthImportNameError.value = 'Name is required'
  } else if (!_IMPORT_NAME_RE.test(v)) {
    oauthImportNameError.value = 'Must match ^[a-z0-9][a-z0-9_-]{0,62}$'
  } else {
    oauthImportNameError.value = null
  }
}

function openImportModal(config) {
  oauthImportConfig.value = config
  oauthImportBaseName.value = _slugify(config.name) + '_oauth'
  oauthImportNameError.value = null
  oauthImportError.value = null
  oauthImportWarning.value = null
}

function cancelImportModal() {
  oauthImportConfig.value = null
  oauthImportBaseName.value = ''
  oauthImportNameError.value = null
  oauthImportError.value = null
  oauthImportWarning.value = null
}

async function doImport() {
  validateImportName()
  if (oauthImportNameError.value) return

  const config = oauthImportConfig.value
  importingId.value = config.id
  oauthImportError.value = null
  oauthImportWarning.value = null
  try {
    const result = await configStore.importOAuthAsSecret(config.id, oauthImportBaseName.value.trim())
    if (!result.auto_refresh_enabled) {
      oauthImportWarning.value = 'No refresh token was stored; auto-refresh is disabled for this secret.'
    }
    // Refresh configs to show updated Authorization header
    await configStore.fetchConfigs()
    if (!oauthImportWarning.value) {
      cancelImportModal()
    }
  } catch (e) {
    oauthImportError.value = e?.data?.detail || e.message || 'Import failed'
    // Keep modal open on 409 so user can retry with different name
  } finally {
    importingId.value = null
  }
}

onMounted(async () => {
  configStore.fetchUserAgentVariables()
  await configStore.fetchConfigs()
  // Load OAuth status for all oauth-enabled HTTP/SSE servers
  for (const cfg of configStore.configList()) {
    if (cfg.oauth_enabled && (cfg.type === 'http' || cfg.type === 'sse')) {
      configStore.fetchOAuthStatus(cfg.id)
    }
  }
  // Issue #1387: load secrets to populate vault health badges
  await secretsStore.fetchIfEmpty()
})

// Issue #1387: Vault health helpers — derive baseName from Authorization header
function vaultBaseName(config) {
  const auth = (config.headers || {}).Authorization || (config.headers || {}).authorization || ''
  const m = auth.match(/^\$\{secret:([^}]+)\}$/)
  return m ? m[1] : null
}

function vaultHealth(config) {
  const baseName = vaultBaseName(config)
  if (!baseName) return null
  return secretsStore.healthFor(baseName)
}

const _VAULT_HEALTH_LABELS = {
  valid: '● token ok',
  expiring_soon: '⚡ expiring',
  expired: '⚠ expired',
  refresh_failed: '✗ refresh failed',
}

const _VAULT_HEALTH_CLASSES = {
  valid: 'bg-success',
  expiring_soon: 'bg-warning text-dark',
  expired: 'bg-warning text-dark',
  refresh_failed: 'bg-danger',
}

function vaultHealthLabel(config) {
  return _VAULT_HEALTH_LABELS[vaultHealth(config)] || '● token ok'
}

function vaultHealthClass(config) {
  return _VAULT_HEALTH_CLASSES[vaultHealth(config)] || 'bg-success'
}

function vaultHealthTooltip(config) {
  const baseName = vaultBaseName(config)
  if (!baseName) return ''
  const secret = secretsStore.secrets.find(s => s.name === baseName)
  if (!secret) return baseName
  const refresh = secret.refresh || {}
  const parts = [`Secret: ${baseName}`]
  if (refresh.last_refresh_at) parts.push(`Last refresh: ${refresh.last_refresh_at}`)
  if (refresh.last_refresh_error) parts.push(`Error: ${refresh.last_refresh_error}`)
  if (secret.refresh?.expires_at) parts.push(`Expires: ${refresh.expires_at}`)
  return parts.join('\n')
}

async function reconnectVault(config) {
  const baseName = vaultBaseName(config)
  if (!baseName) return
  reconnectingId.value = config.id
  clearConnectFeedback(config.id)
  try {
    // Register pending reconnect so polling.js completes it on mcp_oauth_complete
    configStore.startReconnect(config.id, baseName)
    const result = await configStore.initiateOAuth(config.id)
    if (result?.auth_url) {
      window.open(result.auth_url, '_blank', 'noopener,noreferrer')
    }
    const summary = discoverySummaryText(result?.discovery)
    if (summary) {
      setConnectDiscovery(config.id, summary)
    }
  } catch (e) {
    console.error('Reconnect OAuth initiate failed:', e)
    setConnectError(config.id, e?.data?.detail || e.message || 'Failed to connect')
    // Clear the pending reconnect if initiate failed
    const next = new Map(configStore.pendingReconnect)
    next.delete(config.id)
    configStore.pendingReconnect = next
  } finally {
    reconnectingId.value = null
  }
}

// OAuth helpers
function oauthStatusFor(configId) {
  return configStore.oauthStatus.get(configId) || OAUTH_STATUS.UNAUTHENTICATED
}

function oauthStatusLabel(configId) {
  const s = oauthStatusFor(configId)
  if (s === OAUTH_STATUS.AUTHENTICATED) return '● auth'
  if (s === OAUTH_STATUS.EXPIRED) return '⚠ expired'
  return '○ unauth'
}

function oauthStatusClass(configId) {
  const s = oauthStatusFor(configId)
  if (s === OAUTH_STATUS.AUTHENTICATED) return 'bg-success'
  if (s === OAUTH_STATUS.EXPIRED) return 'bg-warning text-dark'
  return 'bg-secondary'
}

async function connectOAuth(config) {
  connectingId.value = config.id
  clearConnectFeedback(config.id)
  try {
    const result = await configStore.initiateOAuth(config.id)
    if (result?.auth_url) {
      window.open(result.auth_url, '_blank', 'noopener,noreferrer')
    }
    const summary = discoverySummaryText(result?.discovery)
    if (summary) {
      setConnectDiscovery(config.id, summary)
    }
  } catch (e) {
    console.error('OAuth initiate failed:', e)
    setConnectError(config.id, e?.data?.detail || e.message || 'Failed to connect')
  } finally {
    connectingId.value = null
  }
}

async function disconnectOAuth(config) {
  disconnectingId.value = config.id
  clearConnectFeedback(config.id)
  try {
    await configStore.disconnectOAuth(config.id)
  } catch (e) {
    console.error('OAuth disconnect failed:', e)
    setConnectError(config.id, e?.data?.detail || e.message || 'Failed to disconnect')
  } finally {
    disconnectingId.value = null
  }
}

function resetForm() {
  form.name = ''
  form.type = 'stdio'
  form.command = ''
  form.args = []
  rawArgs.value = ''
  form.env = {}
  form.url = ''
  form.headers = {}
  form.enabled = true
  form.shared_connection = false
  form.oauth_enabled = false
  form.oauth_scope = ''
  form.oauth_client_id = ''
  form.oauth_client_secret = ''
  form.oauth_resource = ''
  form.oauth_callback_port = null
  form.oauth_custom_callback_path = ''
  form.oauth_custom_callback_port = null
  form.oauth_additional_redirect_uris = ''
  form.user_agent = ''
  editingId.value = null
  formError.value = null
  newEnvKey.value = ''
  newEnvVal.value = ''
  newHeaderKey.value = ''
  newHeaderVal.value = ''
  saveBlockedByPending.value = false
}

function startCreate() {
  resetForm()
  showForm.value = true
}

function editConfig(config) {
  editingId.value = config.id
  form.name = config.name
  form.type = config.type
  form.command = config.command || ''
  form.args = [...(config.args || [])]
  rawArgs.value = (config.args || []).join(' ')
  form.env = { ...(config.env || {}) }
  form.url = config.url || ''
  form.headers = { ...(config.headers || {}) }
  form.enabled = config.enabled
  form.shared_connection = config.shared_connection || false
  form.oauth_enabled = config.oauth_enabled || false
  form.oauth_scope = config.oauth_scope || ''
  form.oauth_client_id = config.oauth_client_id || ''
  form.oauth_client_secret = config.oauth_client_secret || ''
  form.oauth_resource = config.oauth_resource || ''
  form.oauth_callback_port = config.oauth_callback_port || null
  form.oauth_custom_callback_path = config.oauth_custom_callback_path || ''
  form.oauth_custom_callback_port = config.oauth_custom_callback_port || null
  form.oauth_additional_redirect_uris = (config.oauth_additional_redirect_uris || []).join('\n')
  form.user_agent = config.user_agent || ''
  formError.value = null
  showForm.value = true
}

function cancelForm() {
  showForm.value = false
  resetForm()
}

function addEnvVar() {
  if (newEnvKey.value.trim()) {
    form.env[newEnvKey.value.trim()] = newEnvVal.value
    newEnvKey.value = ''
    newEnvVal.value = ''
  }
}

function removeEnvVar(key) {
  delete form.env[key]
}

function addHeader() {
  if (newHeaderKey.value.trim()) {
    form.headers[newHeaderKey.value.trim()] = newHeaderVal.value
    newHeaderKey.value = ''
    newHeaderVal.value = ''
  }
}

function removeHeader(key) {
  delete form.headers[key]
}

function pendingStagingKey() {
  return form.type === 'stdio' ? newEnvKey.value.trim() : newHeaderKey.value.trim()
}

const pendingDiscardWarning = computed(() => saveBlockedByPending.value && !!pendingStagingKey())

function saveForm() {
  if (form.type !== 'stdio' && userAgentError.value) return
  if (pendingStagingKey()) {
    saveBlockedByPending.value = true
    return
  }
  performSave()
}

function confirmSaveAnyway() {
  saveBlockedByPending.value = false
  performSave()
}

function cancelDiscardWarning() {
  saveBlockedByPending.value = false
}

async function performSave() {
  saving.value = true
  formError.value = null
  try {
    const data = {
      name: form.name,
      type: form.type,
      enabled: form.enabled,
      shared_connection: form.shared_connection,
    }
    if (form.type === 'stdio') {
      data.command = form.command
      data.args = rawArgs.value.split(/\s+/).filter(Boolean)
      data.env = form.env
    } else {
      data.url = form.url
      data.headers = form.headers
      data.oauth_enabled = form.oauth_enabled
      if (form.oauth_enabled && form.oauth_scope.trim()) {
        data.oauth_scope = form.oauth_scope.trim()
      }
      data.oauth_client_id = form.oauth_client_id.trim() || null
      data.oauth_client_secret = form.oauth_client_secret.trim() || null
      data.oauth_resource = form.oauth_resource.trim() || null
      data.oauth_callback_port = form.oauth_callback_port ? parseInt(form.oauth_callback_port, 10) : null
      data.oauth_custom_callback_path = form.oauth_custom_callback_path.trim() || null
      data.oauth_custom_callback_port = form.oauth_custom_callback_port
        ? parseInt(form.oauth_custom_callback_port, 10)
        : null
      data.oauth_additional_redirect_uris = form.oauth_additional_redirect_uris
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
      data.user_agent = form.user_agent.trim() || null
    }

    if (editingId.value) {
      await configStore.updateConfig(editingId.value, data)
    } else {
      await configStore.createConfig(data)
    }
    showForm.value = false
    resetForm()
  } catch (error) {
    formError.value = error?.data?.detail || error.message || 'Failed to save'
  } finally {
    saving.value = false
  }
}

function confirmDelete(config) {
  deletingConfig.value = config
}

async function doDelete() {
  saving.value = true
  try {
    await configStore.deleteConfig(deletingConfig.value.id)
    deletingConfig.value = null
  } catch (error) {
    formError.value = error.message || 'Failed to delete'
  } finally {
    saving.value = false
  }
}

// Export: copy a single server as named dict {"serverName": {...}}
async function copyServer(config) {
  try {
    const result = await configStore.exportConfigs([config.id])
    await navigator.clipboard.writeText(JSON.stringify(result, null, 2))
    copiedId.value = config.id
    setTimeout(() => { copiedId.value = null }, 2000)
  } catch {
    // fallback: ignored
  }
}

// Export: copy all servers as named dict
async function exportAll() {
  try {
    const result = await configStore.exportConfigs()
    await navigator.clipboard.writeText(JSON.stringify(result, null, 2))
    exportCopied.value = true
    setTimeout(() => { exportCopied.value = false }, 2000)
  } catch {
    // fallback: ignored
  }
}

// Parse import JSON — accepts named dict {"name": {...}} format
function parseImportJson(raw) {
  const parsed = JSON.parse(raw.trim())
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object with server names as keys')
  }
  return parsed
}

// Import: validate and preview
async function previewImport() {
  importError.value = null
  saving.value = true
  try {
    let servers
    try {
      servers = parseImportJson(importJson.value)
    } catch (e) {
      importError.value = `Invalid JSON: ${e.message}`
      return
    }
    const result = await configStore.importConfigs(servers, true)
    importPreview.value = result
  } catch (error) {
    importError.value = error?.data?.detail || error.message || 'Validation failed'
  } finally {
    saving.value = false
  }
}

// Import: commit after preview
async function commitImport() {
  importError.value = null
  importSuccess.value = null
  saving.value = true
  try {
    const servers = parseImportJson(importJson.value)
    const result = await configStore.importConfigs(servers, false)
    const count = result.imported.length
    importSuccess.value = `Successfully imported ${count} server(s).`
    // Refresh the config list
    await configStore.fetchConfigs()
    // Auto-close after short delay
    setTimeout(() => {
      showImport.value = false
      importJson.value = ''
      importPreview.value = null
      importError.value = null
      importSuccess.value = null
    }, 1500)
  } catch (error) {
    importError.value = error?.data?.detail || error.message || 'Import failed'
  } finally {
    saving.value = false
  }
}

function cancelImport() {
  showImport.value = false
  importJson.value = ''
  importPreview.value = null
  importError.value = null
  importSuccess.value = null
}
</script>

<style scoped>
.config-item {
  padding: 0.5rem;
  border-bottom: 1px solid var(--bs-border-color);
}

.config-item:last-child {
  border-bottom: none;
}

.config-form {
  background: var(--bs-secondary-bg);
}

.oauth-section {
  background: var(--bs-secondary-bg);
}

.config-action-btn {
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.8rem;
  line-height: 1;
}

.btn-xs {
  padding: 0.1rem 0.4rem;
  font-size: 0.75rem;
  line-height: 1.2;
}

.vault-health-badge {
  font-size: 0.7rem;
  cursor: default;
  white-space: pre;
}

.preview-item {
  padding: 0.2rem 0;
  border-bottom: 1px solid var(--bs-border-color);
}

.preview-item:last-child {
  border-bottom: none;
}

.tools-panel {
  background: var(--bs-secondary-bg);
}

.bg-needs-auth {
  background-color: #fd7e14 !important;
  color: #fff;
}
</style>
