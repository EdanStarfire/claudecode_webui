"""Config endpoints: /api/config — Backend-owned sections only (issue #498).

Backend owns everything in AppConfig except networking/backend_connection
(Frontend-owned — see src/routers/config.py's merged-read). This endpoint
never reads or writes those two sections; Frontend's own /api/config splits
incoming writes and merges this response with its local networking read.
"""

from fastapi import APIRouter, Request

from shared.exception_handlers import handle_exceptions


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/config")
    @handle_exceptions("get config")
    async def get_config():
        """Return Backend-owned application config sections (excludes networking)."""
        from ..config_manager import default_pricing_rates
        config = webui.tenant_context.load_config()
        result = config.to_dict()
        result.pop("networking", None)
        result["pricing_defaults"] = {
            model_id: rates.to_dict()
            for model_id, rates in default_pricing_rates().items()
        }
        # Issue #1998: process-level capability flag, deliberately not part of the
        # persisted AppConfig model (it's not user-configurable — only set at Backend
        # startup via --enable-session-recording). Frontend's merged-config read
        # already spreads this response, so no relay-side plumbing is needed.
        result["capabilities"] = {
            "session_recording_available": webui.service.get_session_recording_enabled(),
        }
        return {"config": result}

    @router.put("/api/config")
    @handle_exceptions("update config", value_error_status=400)
    async def update_config(request: Request):
        """Update Backend-owned application config sections with side effects."""
        from ..config_manager import save_config
        body = await request.json()
        config = webui.tenant_context.load_config()
        old_sync = config.features.skill_sync_enabled

        # Merge features section
        if "features" in body:
            features = body["features"]
            if "skill_sync_enabled" in features:
                config.features.skill_sync_enabled = features["skill_sync_enabled"]
            if "max_subagents_per_session" in features:
                val = features["max_subagents_per_session"]
                if not isinstance(val, int) or not (1 <= val <= 200):
                    raise ValueError("max_subagents_per_session must be an integer between 1 and 200")
                config.features.max_subagents_per_session = val
            if "forward_subagent_text" in features:
                val = features["forward_subagent_text"]
                if not isinstance(val, bool):
                    raise ValueError("forward_subagent_text must be a boolean")
                config.features.forward_subagent_text = val
            if "allow_background_agent" in features:
                val = features["allow_background_agent"]
                if not isinstance(val, bool):
                    raise ValueError("allow_background_agent must be a boolean")
                config.features.allow_background_agent = val
            if "resume_batch_size" in features:
                val = features["resume_batch_size"]
                if not isinstance(val, int) or val < 1:
                    raise ValueError("resume_batch_size must be a positive integer")
                config.features.resume_batch_size = val
            if "resume_batch_delay_seconds" in features:
                val = features["resume_batch_delay_seconds"]
                if not isinstance(val, int) or val < 0:
                    raise ValueError("resume_batch_delay_seconds must be a non-negative integer")
                config.features.resume_batch_delay_seconds = val
            if "block_cross_session_messaging" in features:
                val = features["block_cross_session_messaging"]
                if not isinstance(val, bool):
                    raise ValueError("block_cross_session_messaging must be a boolean")
                config.features.block_cross_session_messaging = val
            if "auto_mode_server_classifier" in features:
                val = features["auto_mode_server_classifier"]
                if not isinstance(val, bool):
                    raise ValueError("auto_mode_server_classifier must be a boolean")
                config.features.auto_mode_server_classifier = val
            if "compact_minion_tree_rows" in features:
                val = features["compact_minion_tree_rows"]
                if not isinstance(val, bool):
                    raise ValueError("compact_minion_tree_rows must be a boolean")
                config.features.compact_minion_tree_rows = val
            if "cross_project_messages_per_hour" in features:
                val = features["cross_project_messages_per_hour"]
                if isinstance(val, bool) or not isinstance(val, int) or not (1 <= val <= 1000):
                    raise ValueError("cross_project_messages_per_hour must be an integer between 1 and 1000")
                config.features.cross_project_messages_per_hour = val

        # Merge proxy section (issue #1050)
        if "proxy" in body:
            proxy_data = body["proxy"]
            if "proxy_image" in proxy_data:
                config.proxy.proxy_image = str(proxy_data["proxy_image"])

        # Merge legion section (issue #1064)
        if "legion" in body:
            legion_data = body["legion"]
            if "max_concurrent_minions" in legion_data:
                val = legion_data["max_concurrent_minions"]
                if not isinstance(val, int) or val < 1:
                    raise ValueError("max_concurrent_minions must be a positive integer")
                config.legion.max_concurrent_minions = val

        # Merge analytics section (issue #2619)
        if "analytics" in body:
            from ..config_manager import MIN_ANALYTICS_RETENTION_DAYS
            analytics_body = body["analytics"]
            if "retention_days" in analytics_body:
                val = analytics_body["retention_days"]
                if isinstance(val, bool) or not isinstance(val, int) \
                        or val < MIN_ANALYTICS_RETENTION_DAYS:
                    raise ValueError(
                        "analytics.retention_days must be an integer of at least "
                        f"{MIN_ANALYTICS_RETENTION_DAYS}"
                    )
                config.analytics.retention_days = val

        # Merge followups section (issue #2672)
        if "followups" in body:
            from ..config_manager import COMPLETED_KEEP_DAYS_CHOICES
            followups_body = body["followups"]
            if "completed_keep_days" in followups_body:
                val = followups_body["completed_keep_days"]
                if isinstance(val, bool) or val not in COMPLETED_KEEP_DAYS_CHOICES:
                    raise ValueError("followups.completed_keep_days must be 1, 3, 7 or 14")
                config.followups.completed_keep_days = val

        # Merge at_a_glance section (issue #2681)
        if "at_a_glance" in body:
            from ..config_manager import QUIET_MINUTES_MAX, QUIET_MINUTES_MIN
            glance_body = body["at_a_glance"]
            if "quiet_threshold_minutes" in glance_body:
                val = glance_body["quiet_threshold_minutes"]
                if isinstance(val, bool) or not isinstance(val, int) \
                        or not QUIET_MINUTES_MIN <= val <= QUIET_MINUTES_MAX:
                    raise ValueError(
                        "at_a_glance.quiet_threshold_minutes must be a whole number from "
                        f"{QUIET_MINUTES_MIN} to {QUIET_MINUTES_MAX}"
                    )
                config.at_a_glance.quiet_threshold_minutes = val

        # Merge summarizer section (issue #2723)
        summarizer_changed = False
        if "summarizer" in body:
            from ..config_manager import SUMMARIZER_MAX_SESSIONS, SUMMARIZER_MIN_SESSIONS
            summarizer_body = body["summarizer"]
            for key in ("enabled", "show_project", "use_headlines"):
                if key in summarizer_body:
                    val = summarizer_body[key]
                    if not isinstance(val, bool):
                        raise ValueError(f"summarizer.{key} must be a boolean")
                    summarizer_changed |= getattr(config.summarizer, key) != val
                    setattr(config.summarizer, key, val)
            if "session_count" in summarizer_body:
                val = summarizer_body["session_count"]
                if isinstance(val, bool) or not isinstance(val, int) \
                        or not SUMMARIZER_MIN_SESSIONS <= val <= SUMMARIZER_MAX_SESSIONS:
                    raise ValueError(
                        "summarizer.session_count must be a whole number from "
                        f"{SUMMARIZER_MIN_SESSIONS} to {SUMMARIZER_MAX_SESSIONS}"
                    )
                summarizer_changed |= config.summarizer.session_count != val
                config.summarizer.session_count = val
            if "daily_limit" in summarizer_body:  # read live by the dispatcher (issue #2724)
                from ..config_manager import SUMMARIZER_MAX_DAILY_LIMIT
                val = summarizer_body["daily_limit"]
                if isinstance(val, bool) or not isinstance(val, int) \
                        or not 1 <= val <= SUMMARIZER_MAX_DAILY_LIMIT:
                    raise ValueError(
                        f"summarizer.daily_limit must be a whole number from 1 to {SUMMARIZER_MAX_DAILY_LIMIT}"
                    )
                config.summarizer.daily_limit = val

        # Merge pricing section (issue #1125)
        if "pricing" in body:
            from ..config_manager import ModelRates
            pricing_body = body["pricing"]
            if "default_model" in pricing_body:
                config.pricing.default_model = str(pricing_body["default_model"])
            if "rates" in pricing_body:
                raw_rates = pricing_body["rates"]
                if not isinstance(raw_rates, dict):
                    raise ValueError("pricing.rates must be an object")
                for model_id, rate_data in raw_rates.items():
                    if not isinstance(rate_data, dict):
                        raise ValueError(f"pricing.rates.{model_id} must be an object")
                    for key in ("input", "output", "cache_write", "cache_write_1h", "cache_read"):
                        val = rate_data.get(key)
                        if val is not None and (not isinstance(val, (int, float)) or float(val) < 0):
                            raise ValueError(
                                f"pricing.rates.{model_id}.{key} must be a non-negative number"
                            )
                    config.pricing.rates[model_id] = ModelRates.from_dict(rate_data)
            if "removed_models" in pricing_body:
                removed = pricing_body["removed_models"]
                if not isinstance(removed, list) or not all(isinstance(m, str) for m in removed):
                    raise ValueError("pricing.removed_models must be a list of strings")
                for model_id in removed:
                    if model_id == config.pricing.default_model:
                        raise ValueError(
                            f"Cannot remove '{model_id}' because it is the default_model"
                        )
                    config.pricing.rates.pop(model_id, None)

        save_config(config, webui.tenant_context.config_file)

        # Side effects for skill sync toggle
        new_sync = config.features.skill_sync_enabled
        if old_sync and not new_sync:
            await webui.service.cleanup_skill_symlinks()
        elif not old_sync and new_sync:
            await webui.service.sync_skills()

        if summarizer_changed:  # applied without a restart (issue #2723)
            await webui.service.apply_summarizer_config()

        from ..config_manager import default_pricing_rates
        result = config.to_dict()
        result.pop("networking", None)
        result["pricing_defaults"] = {
            model_id: rates.to_dict()
            for model_id, rates in default_pricing_rates().items()
        }
        return {"config": result}

    return router
