"""
Pre-`self` construction helpers for SessionCoordinator.__init__ (issue #2267,
epic #1990 stage 7 residual).

`build_core_managers()` constructs the collaborators that depend only on
data_dir and/or each other (never on the coordinator instance itself), in
the same dependency order SessionCoordinator.__init__ built them in before
this extraction. `build_legion_system()` factors out LegionSystem's
AppConfig-loading and throwaway-storage-manager construction; it still
takes `coordinator` because LegionSystem's `session_port` is the
coordinator itself, so it can only run after `self` exists.

Collaborators that take `coordinator=self` at construction time (queue_processor,
delivery_gate, resource_mcp_tools, links_mcp_tools, tool_call_tracker,
message_pipeline, session_launcher, archive_coordinator, session_resources,
session_query) are NOT built here — a pre-`self` builder cannot construct
them, so they stay in SessionCoordinator.__init__ itself.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from backend.credential_vault import CredentialVault
from backend.hook_config_manager import HookConfigManager
from backend.mcp.oneshot_connection import McpOneshotConnector
from backend.mcp.shared_connection_manager import SharedMcpConnectionManager
from backend.mcp_config_manager import McpConfigManager
from backend.oauth_callback_listener_manager import OAuthCallbackListenerManager
from backend.oauth_manager import OAuthFlowManager
from backend.profile_manager import ProfileManager
from backend.provider_catalog import ProviderCatalogStore
from backend.template_manager import TemplateManager

from .data_storage import DataStorageManager
from .followups import FollowUpService
from .global_group_manager import GlobalGroupManager
from .legion_system import LegionSystem
from .mcp.relay_mcp_tools import RelayMCPTools
from .mcp.user_agent import user_agent_for
from .message_parser import MessageParser, MessageProcessor
from .oauth_refresh_manager import OAuthRefreshManager
from .oauth_secret_bundle_manager import OAuthSecretBundleManager
from .pending_store import PendingStore
from .project_manager import ProjectManager
from .queue_manager import QueueManager
from .relay.audit import RelayAuditLog
from .relay.call_registry import RelayCallRegistry
from .relay.gate import RelayPolicyGate
from .relay.grants import GrantStore
from .relay.handles import RelayHandleIndex
from .relay.inbound.manager import InboundManager
from .relay.permission_bridge import RelayPermissionBridge
from .relay.prompt_broker import RelayPromptBroker
from .relay.service import RelayService
from .relay.validation import register_relay_manager
from .relay_manager import RelayManager
from .secrets_service import SecretsService
from .session_manager import SessionManager
from .vault_refresh_manager import VaultRefreshManager

if TYPE_CHECKING:
    from .session_coordinator import SessionCoordinator
    from .tenant_context import TenantContext


@dataclass
class RelayRuntime:
    """Issue #2103: the relay collaborators the coordinator exposes as properties."""

    manager: RelayManager
    service: RelayService
    audit: RelayAuditLog
    gate: RelayPolicyGate
    bridge: RelayPermissionBridge
    mcp_tools: RelayMCPTools
    call_registry: RelayCallRegistry
    broker: RelayPromptBroker
    inbound: InboundManager  # issue #2103 stage 3a: Socket Mode self-DM instructions


@dataclass
class CoreManagers:
    """Collaborators SessionCoordinator.__init__ can construct before `self` exists."""

    session_manager: SessionManager
    template_manager: TemplateManager
    project_manager: ProjectManager
    global_group_manager: GlobalGroupManager
    followups: FollowUpService  # issue #2631
    message_parser: MessageParser
    message_processor: MessageProcessor
    credential_vault: CredentialVault
    profile_manager: ProfileManager
    mcp_config_manager: McpConfigManager
    hook_config_manager: HookConfigManager
    provider_catalog_store: ProviderCatalogStore
    oauth_manager: OAuthFlowManager
    oauth_refresh_manager: OAuthRefreshManager
    # Issue #1484: unwired — SessionCoordinator.__init__ still wires its
    # set_cfg_lookup() closure after `self` exists, since the closure
    # captures self.mcp_config_manager.
    shared_mcp_manager: SharedMcpConnectionManager
    mcp_oneshot_connector: McpOneshotConnector
    oauth_callback_listener_manager: OAuthCallbackListenerManager
    vault_refresh_manager: VaultRefreshManager
    secrets_service: SecretsService
    oauth_secret_bundle_manager: OAuthSecretBundleManager
    queue_manager: QueueManager
    pending_store: PendingStore
    # Issue #2103: relay asset, handle index and the live policy/handle service.
    relay_manager: RelayManager
    relay_service: RelayService
    relay: RelayRuntime


def build_core_managers(
    data_dir: Path,
    session_manager: SessionManager | None,
    template_manager: TemplateManager | None,
    host: str,
    tenant_context: TenantContext,
) -> CoreManagers:
    """Construct the ~18 pure/already-built-manager collaborators, in the
    same dependency order SessionCoordinator.__init__ built them in."""
    # Issue #2184: construct-if-not-given — see SessionCoordinator.__init__'s
    # own comment on this convention for session_manager/template_manager.
    session_manager = session_manager or SessionManager(data_dir)
    template_manager = template_manager or TemplateManager(data_dir)
    project_manager = ProjectManager(data_dir)
    global_group_manager = GlobalGroupManager(data_dir)
    followups = FollowUpService(session_manager.sessions_dir, session_manager.get_session_info)

    def _followup_names(session_id: str):
        info = session_manager.peek_session(session_id)
        if info is None:
            return None
        project = project_manager._active_projects.get(info.project_id) if info.project_id else None
        return info.name, info.project_id, project.name if project else None

    followups.name_lookup = _followup_names
    message_parser = MessageParser()
    message_processor = MessageProcessor(message_parser)

    credential_vault = CredentialVault(data_dir)
    profile_manager = ProfileManager(data_dir)
    mcp_config_manager = McpConfigManager(data_dir)
    hook_config_manager = HookConfigManager(data_dir)
    provider_catalog_store = ProviderCatalogStore(data_dir, home_dir=tenant_context.home_dir)
    async def _oauth_server_config(server_id: str) -> tuple[str | None, str | None]:
        config = await mcp_config_manager.get_config(server_id)
        return (config.url, config.oauth_resource) if config else (None, None)

    async def _oauth_user_agent(server_id: str) -> str | None:
        return user_agent_for(await mcp_config_manager.get_config(server_id))

    oauth_manager = OAuthFlowManager(
        data_dir,
        server_config_resolver=_oauth_server_config,
        user_agent_resolver=_oauth_user_agent,
    )
    oauth_refresh_manager = OAuthRefreshManager(oauth_manager)

    shared_mcp_manager = SharedMcpConnectionManager(
        oauth_manager, oauth_refresh_manager, credential_vault,
    )
    mcp_oneshot_connector = McpOneshotConnector(oauth_manager, credential_vault)
    oauth_callback_listener_manager = OAuthCallbackListenerManager(oauth_manager, host=host)
    vault_refresh_manager = VaultRefreshManager(credential_vault)

    secrets_service = SecretsService(
        credential_vault,
        vault_refresh_manager,
        session_manager,
        template_manager,
        profile_manager,
        mcp_config_manager,
    )
    oauth_secret_bundle_manager = OAuthSecretBundleManager(
        credential_vault,
        oauth_manager,
        mcp_config_manager,
        vault_refresh_manager,
    )

    queue_manager = QueueManager()
    pending_store = PendingStore()

    relay_manager = RelayManager(data_dir, credential_vault)
    register_relay_manager(relay_manager)  # write-path policy validation resolves adapters
    secrets_service.relay_manager = relay_manager  # relay credentials count as secret usage
    relay_audit = RelayAuditLog(data_dir)
    relay_service = RelayService(
        relay_manager, RelayHandleIndex(session_manager.has_session),
        session_manager, template_manager, profile_manager, audit=relay_audit,
    )
    relay_service.attach_policy_audit(session_manager)  # issue #2355
    oauth_callback_listener_manager.set_relay_oauth(relay_manager)
    relay_gate = RelayPolicyGate(relay_service, relay_manager, session_manager, GrantStore())

    async def _audit_channel_name(relay_id: str, channel_id: str) -> str | None:
        """Best-effort label for a policy-audit record (background task; bounded lookup)."""
        if relay_id not in relay_manager.relays or not relay_manager.has_token(relay_id, "user"):
            return None
        label = await relay_gate.names.channel_label(
            relay_manager.adapter_for(relay_id), relay_id, channel_id,
            getattr(relay_manager.relays[relay_id], "owner_user_id", None),
        )
        return None if label == channel_id else label

    relay_service.channel_namer = _audit_channel_name
    relay_bridge = RelayPermissionBridge(relay_gate, relay_service, relay_audit)
    relay_registry = RelayCallRegistry()
    relay_broker = RelayPromptBroker(relay_registry, relay_bridge)
    relay_inbound = InboundManager(
        relay_manager=relay_manager, relay_service=relay_service, session_manager=session_manager,
        audit=relay_audit, relays_root=data_dir / "relays", names=relay_gate.names,
    )
    relay_service.change_listeners.append(relay_inbound.schedule_reevaluate)  # monitors (3b-i)
    relay_manager.change_listeners.append(relay_inbound.schedule_refresh)
    relay_service.monitor_summary = relay_inbound.session_monitor_summary  # 3d-ii: chip counts / dot
    relay_manager.inbound_status_provider = relay_inbound.status_for
    relay_gate.thread_grants = relay_inbound.has_thread_grant
    relay_gate.scope_existing = relay_inbound.scope_monitor_exists  # 3b-ii: no second consent prompt
    relay = RelayRuntime(
        inbound=relay_inbound,
        manager=relay_manager,
        service=relay_service,
        audit=relay_audit,
        gate=relay_gate,
        bridge=relay_bridge,
        mcp_tools=RelayMCPTools(
            relay_gate, relay_audit, relay_broker, inbound_lookup=relay_inbound.service_for,
        ),
        call_registry=relay_registry,
        broker=relay_broker,
    )

    return CoreManagers(
        session_manager=session_manager,
        template_manager=template_manager,
        project_manager=project_manager,
        global_group_manager=global_group_manager,
        followups=followups,
        message_parser=message_parser,
        message_processor=message_processor,
        credential_vault=credential_vault,
        profile_manager=profile_manager,
        mcp_config_manager=mcp_config_manager,
        hook_config_manager=hook_config_manager,
        provider_catalog_store=provider_catalog_store,
        oauth_manager=oauth_manager,
        oauth_refresh_manager=oauth_refresh_manager,
        shared_mcp_manager=shared_mcp_manager,
        mcp_oneshot_connector=mcp_oneshot_connector,
        oauth_callback_listener_manager=oauth_callback_listener_manager,
        vault_refresh_manager=vault_refresh_manager,
        secrets_service=secrets_service,
        oauth_secret_bundle_manager=oauth_secret_bundle_manager,
        queue_manager=queue_manager,
        pending_store=pending_store,
        relay_manager=relay_manager,
        relay_service=relay_service,
        relay=relay,
    )


def build_legion_system(
    coordinator: SessionCoordinator,
    data_dir: Path,
    template_manager: TemplateManager,
    tenant_context: TenantContext,
) -> LegionSystem:
    """Construct LegionSystem. Needs `coordinator` to exist first — its
    `session_port` is the coordinator itself — but the AppConfig-loading and
    throwaway-storage-manager construction around it carry no such
    dependency, so they're factored out here rather than left inline."""
    dummy_storage = DataStorageManager(data_dir / "legion_temp")
    app_config = tenant_context.load_config()
    return LegionSystem(
        session_port=coordinator,
        data_storage_manager=dummy_storage,
        template_manager=template_manager,
        default_max_minions=app_config.legion.max_concurrent_minions,
        history_retention=app_config.history_retention,
    )
