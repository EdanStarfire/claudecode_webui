"""
Configuration manager for Claude Code WebUI.

Handles application config file creation, loading, and validation.
Config file location: ~/.config/cc_webui/config.json
"""

import asyncio
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from shared.config_file_lock import atomic_write_text, locked_config_write
from shared.config_models import NetworkingConfig


def default_config_dir() -> Path:
    """The global config directory — issue #2268 AC1: a function, not a module
    constant, so it's never evaluated at import time (before a TenantContext
    with a possibly-different home_dir could exist)."""
    return Path.home() / ".config" / "cc_webui"


def default_config_file() -> Path:
    return default_config_dir() / "config.json"

LOCALHOST_ADDRESSES = {"127.0.0.1", "localhost", "::1"}

# ---------------------------------------------------------------------------
# Pricing configuration
# ---------------------------------------------------------------------------

# Canonical model IDs for built-in defaults
_SONNET_4_6 = "claude-sonnet-4-6"
_OPUS_4_7 = "claude-opus-4-7"
_HAIKU_4_5 = "claude-haiku-4-5"

# Short-name aliases -> the CURRENT model of that family. An alias is only used when no model ID
# is stored with the usage (the stored ID is the model that ran).
_MODEL_ALIASES: dict[str, str] = {
    "sonnet": "claude-sonnet-5-6",
    "opus": "claude-opus-5-6",
    "opusplan": "claude-opus-5-6",
    "haiku": "claude-haiku-5-5",
    "fable": "claude-fable-5-2",
    "claude-opus-4-0": "claude-opus-4",
    "claude-sonnet-4-0": "claude-sonnet-4",
}

_DATE_SUFFIX = re.compile(r"-\d{8}$")
_BARE_NAME = re.compile(r"^(sonnet|opus|haiku|fable|mythos)-\d[\d-]*$")

# Models priced by prompt length where only the lower rate is built in (issue #2725): Haiku 5.5
# above 100,000 prompt tokens costs more; stored usage is summed per turn, so it cannot tell.
PROMPT_TIERED_MODELS = frozenset({"claude-haiku-5-5"})


def normalize_model_id(model: str | None) -> str | None:
    """Resolve an alias, a dated or suffixed ID (``-20251001``, ``[1m]``) to its canonical form."""
    if model is None:
        return None
    key = model.lower().strip()
    key = re.sub(r"\[[^\]]*\]$", "", key).replace(".", "-")
    if key.endswith("-latest"):
        key = key[: -len("-latest")]
    key = _DATE_SUFFIX.sub("", key)
    if _BARE_NAME.match(key):
        key = f"claude-{key}"
    return _MODEL_ALIASES.get(key, key)


def is_prompt_tiered(model: str | None) -> bool:
    return normalize_model_id(model) in PROMPT_TIERED_MODELS


def _default_rates() -> "dict[str, ModelRates]":
    """Built-in prices, USD per 1 M tokens.

    Source: https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-12-31).
    Columns: input, output, 5-minute cache write, 1-hour cache write, cache read. Haiku 5.5 is
    the rate for prompts up to 100,000 tokens (above that: 0.50 / 2.50 / 0.625 / 1.00 / 0.05).
    """
    table = {
        "claude-fable-5-2": (8.0, 40.0, 10.0, 16.0, 0.20),
        "claude-mythos-5-2": (8.0, 40.0, 10.0, 16.0, 0.20),
        "claude-fable-5-1": (10.0, 50.0, 12.5, 20.0, 0.25),
        "claude-mythos-5-1": (10.0, 50.0, 12.5, 20.0, 0.25),
        "claude-fable-5": (10.0, 50.0, 12.5, 20.0, 1.0),
        "claude-mythos-5": (10.0, 50.0, 12.5, 20.0, 1.0),
        "claude-opus-5-6": (4.0, 20.0, 5.0, 8.0, 0.20),
        "claude-opus-5-5": (4.0, 20.0, 5.0, 8.0, 0.20),
        "claude-opus-5": (5.0, 25.0, 6.25, 10.0, 0.50),
        "claude-opus-4-8": (5.0, 25.0, 6.25, 10.0, 0.50),
        "claude-opus-4-7": (5.0, 25.0, 6.25, 10.0, 0.50),
        "claude-opus-4-6": (5.0, 25.0, 6.25, 10.0, 0.50),
        "claude-opus-4-5": (5.0, 25.0, 6.25, 10.0, 0.50),
        "claude-opus-4-1": (15.0, 75.0, 18.75, 30.0, 1.50),
        "claude-opus-4": (15.0, 75.0, 18.75, 30.0, 1.50),
        "claude-sonnet-5-6": (2.0, 10.0, 2.5, 4.0, 0.10),
        "claude-sonnet-5-5": (2.0, 10.0, 2.5, 4.0, 0.10),
        "claude-sonnet-5": (2.0, 10.0, 2.5, 4.0, 0.20),
        "claude-sonnet-4-6": (3.0, 15.0, 3.75, 6.0, 0.30),
        "claude-sonnet-4-5": (3.0, 15.0, 3.75, 6.0, 0.30),
        "claude-sonnet-4": (3.0, 15.0, 3.75, 6.0, 0.30),
        "claude-haiku-5-5": (0.10, 0.50, 0.125, 0.20, 0.01),
        "claude-haiku-4-5": (1.0, 5.0, 1.25, 2.0, 0.10),
    }
    return {
        model_id: ModelRates(
            input=i, output=o, cache_write=w5, cache_write_1h=w1, cache_read=r
        )
        for model_id, (i, o, w5, w1, r) in table.items()
    }


# Built-in values (input, output, cache_write, cache_read) that earlier versions wrote into the
# saved config; a saved rate equal to one of these is an old default, not an owner edit (#2725).
_SUPERSEDED_DEFAULTS: dict[str, tuple[float, float, float, float]] = {
    _SONNET_4_6: (3.0, 15.0, 3.75, 0.30),
    _OPUS_4_7: (15.0, 75.0, 18.75, 1.50),
    _HAIKU_4_5: (0.80, 4.0, 1.0, 0.08),
}


def default_pricing_rates() -> "dict[str, ModelRates]":
    """Public alias for _default_rates(). Returns built-in pricing defaults."""
    return _default_rates()


@dataclass
class ModelRates:
    """USD per 1 M tokens for a single model. ``cache_write`` is the 5-minute write rate."""

    input: float = 0.0
    output: float = 0.0
    cache_write: float = 0.0
    cache_read: float = 0.0
    cache_write_1h: float | None = None  # None: not set, the single cache_write value applies

    @property
    def effective_cache_write_1h(self) -> float:
        return self.cache_write_1h if self.cache_write_1h is not None else self.cache_write

    @classmethod
    def from_dict(cls, data: dict) -> "ModelRates":
        one_hour = data.get("cache_write_1h")
        return cls(
            input=float(data.get("input", 0.0)),
            output=float(data.get("output", 0.0)),
            cache_write=float(data.get("cache_write", 0.0)),
            cache_read=float(data.get("cache_read", 0.0)),
            cache_write_1h=float(one_hour) if one_hour is not None else None,
        )

    def to_dict(self) -> dict:
        return {
            "input": self.input,
            "output": self.output,
            "cache_write": self.cache_write,
            "cache_write_1h": self.effective_cache_write_1h,
            "cache_read": self.cache_read,
        }


@dataclass
class PricingConfig:
    """Per-model pricing table and default model fallback."""

    rates: dict[str, ModelRates] = field(default_factory=_default_rates)
    default_model: str = _SONNET_4_6

    @classmethod
    def from_dict(cls, data: dict) -> "PricingConfig":
        raw_rates = data.get("rates", {})
        rates = {}
        for model_id, r in raw_rates.items():
            if not isinstance(r, dict):
                continue
            if "cache_write_1h" not in r and model_id in _SUPERSEDED_DEFAULTS:
                # Saved by a version without the 1-hour rate: keep it only if it differs from
                # the built-in value of that time (an owner edit); else take the new built-in.
                saved = tuple(float(r.get(k, 0.0)) for k in ("input", "output", "cache_write", "cache_read"))
                if saved == _SUPERSEDED_DEFAULTS[model_id]:
                    continue
            rates[model_id] = ModelRates.from_dict(r)
        # Merge with defaults so unknown models in config don't lose built-in entries
        merged = _default_rates()
        merged.update(rates)
        return cls(
            rates=merged,
            default_model=data.get("default_model", _SONNET_4_6),
        )

    def to_dict(self) -> dict:
        return {
            "_comment": (
                "Pricing rates in USD per 1 M tokens. "
                "Edit to override without restarting the server. "
                "Cost is recomputed at query time from the current file."
            ),
            "default_model": self.default_model,
            "rates": {model_id: r.to_dict() for model_id, r in self.rates.items()},
        }

    def get_rates(self, model: str | None) -> tuple[ModelRates | None, bool]:
        """Return (ModelRates, rates_known).

        Tries the given model, then its normalized form (alias, dated or suffixed ID), then
        the configured default_model (``rates_known`` False: the model has no rates of its own).
        Returns (None, False) only when not even the default model has rates.
        """
        if model:
            if model in self.rates:
                return self.rates[model], True
            canonical = normalize_model_id(model)
            if canonical and canonical in self.rates:
                return self.rates[canonical], True
        if self.default_model in self.rates:
            return self.rates[self.default_model], False
        return None, False


def compute_cost(rates: ModelRates, counts: dict[str, Any]) -> float:
    """Compute estimated cost in USD given ModelRates and token counts dict."""
    return sum(compute_cost_breakdown(rates, counts).values())


def compute_cost_breakdown(rates: ModelRates, counts: dict[str, Any]) -> dict[str, float]:
    """Return per-type cost breakdown in USD given ModelRates and token counts dict.

    ``cache_write_tokens`` is the total; ``cache_write_tokens_1h`` (when stored) is the part
    written with the 1-hour lifetime, the rest is priced at the 5-minute rate.
    """
    m = 1_000_000.0
    written = int(counts.get("cache_write_tokens") or 0)
    hour = min(int(counts.get("cache_write_tokens_1h") or 0), written)
    return {
        "input_cost_usd": rates.input * int(counts.get("input_tokens") or 0) / m,
        "output_cost_usd": rates.output * int(counts.get("output_tokens") or 0) / m,
        "cache_write_cost_usd": (
            rates.cache_write * (written - hour) + rates.effective_cache_write_1h * hour
        ) / m,
        "cache_read_cost_usd": rates.cache_read * int(counts.get("cache_read_tokens") or 0) / m,
    }


@dataclass
class FeaturesConfig:
    skill_sync_enabled: bool = True
    disable_openai_responses_count_tokens_api: bool = True  # issue #1473
    streaming_text_enabled: bool = True  # Issue #1486 — global kill switch (False disables platform-wide)
    max_subagents_per_session: int = 200  # Issue #1670 — global cap on concurrent subagent spawns
    forward_subagent_text: bool = True  # Issue #1671 — forward subagent assistant text/thinking to parent stream
    allow_background_agent: bool = False  # Issue #1688 — permit Agent(run_in_background=True) in Legion sessions instead of denying (default: off, preserves #1133 behavior)
    resume_batch_size: int = 10  # Issue #1733 — default batch size for throttled "Resume Sessions"
    resume_batch_delay_seconds: int = 5  # Issue #1791 — default pause between resume batches
    block_cross_session_messaging: bool = True  # Issue #1901/#1899 — force crossSessionInbound="refuse" and deny outbound SendMessage/ListAgents to non-local targets
    auto_mode_server_classifier: bool = True  # Issue #2009 — server-side Auto Mode classifier (free when eligible, CLI >= 2.1.319: when the server check cannot answer (telemetry/feature flags off, gateway) the action is asked or denied, no fallback to the local classifier, and the turn ends with is_error; default on per owner decision, may revisit after real-world observation)
    cross_project_messages_per_hour: int = 30  # Issue #2745 — per agent, to agents in other projects
    compact_minion_tree_rows: bool = True  # Issue #2061 — opt-out compact single-line minion tree rows (default: on)


@dataclass
class ProxyConfig:
    proxy_image: str = "claude-proxy:local"  # Default proxy image for sessions that don't override


@dataclass
class LegionConfig:
    max_concurrent_minions: int = 20  # Global default max concurrent minions per Legion project


@dataclass
class BackgroundCallsConfig:
    """Suppression flags for ambient/background SDK calls.

    Defaults match a self-hosted/fleet deployment posture: minimize
    incidental API traffic. Per-session config can opt back in.
    """

    disable_auto_memory: bool = True
    disable_claudeai_mcp_servers: bool = True
    disable_background_tasks: bool = True
    disable_nonessential_traffic: bool = True
    disable_cron: bool = True
    disable_feedback_survey: bool = True
    disable_telemetry: bool = True
    subprocess_env_scrub: bool = False
    skip_version_check: bool = True
    dont_inherit_env: bool = False  # leaving off — breaks Docker/proxy flows


@dataclass
class IdleWatchdogConfig:
    enabled: bool = False
    timeout_seconds: int = 300


@dataclass
class ErrorRateWatchdogConfig:
    enabled: bool = False
    min_calls: int = 10
    threshold: float = 0.6


@dataclass
class WatchdogConfig:
    """Watchdog service configuration. All defaults OFF — templates opt in."""
    enabled: bool = False
    poll_interval_seconds: int = 60
    idle: IdleWatchdogConfig = field(default_factory=IdleWatchdogConfig)
    error_rate: ErrorRateWatchdogConfig = field(default_factory=ErrorRateWatchdogConfig)


@dataclass
class SecretsConfig:
    """Configuration for the secrets keyring backend (issue #827)."""
    backend_override: str | None = None  # Force a specific backend (e.g., "CryptFileKeyring")
    keyring_service_name: str = "cc_webui"  # Service name used in keyring calls


@dataclass
class HistoryRetentionConfig:
    """Retention policy for schedule_history.jsonl rotation."""

    max_entries: int = 500
    max_age_days: int = 30
    rotation_interval_seconds: int = 300
    rotation_trigger_count: int = 100
    enabled: bool = True


@dataclass
class PerformanceConfig:
    """Cold-scan / history-index tuning (issue #2030, stage 2). Values are clamped >= 1 at use."""

    # Threads in the dedicated cold-scan pool; None = min(4, cpu_count).
    cold_scan_workers: int | None = None
    # Sessions whose history index stays cached (LRU); evicted ones simply re-scan lazily.
    history_index_cache_max: int = 32
    # Seconds a /history_index request waits for a cold scan before answering 503 index_building.
    history_index_wait_s: float = 20.0
    # Threads in the dedicated whole-history search pool (issue #2030 stage 3); separate from
    # the cold-scan pool and the default executor. Clamped >= 1 at use.
    search_workers: int = 2
    # Concurrent distinct search flights per session (extra requests answer 503 search_busy).
    search_max_flights_per_session: int = 2


@dataclass
class AnalyticsConfig:
    """Analytics subsystem switches (issue #2437)."""

    # Automatic rebuild of Portfolio lifecycle history from messages.jsonl. When false the
    # service does not run and the stints API reports state idle / coverage unknown.
    history_backfill: bool = True
    # Issue #2619: age limit for time-series analytics rows (audit events, per-turn usage).
    retention_days: int = 365


MIN_ANALYTICS_RETENTION_DAYS = 30
DEFAULT_ANALYTICS_RETENTION_DAYS = 365


def normalize_retention_days(value) -> int:
    """Stored value -> days: invalid types fall back to the default, below-minimum is raised."""
    if isinstance(value, bool) or not isinstance(value, int):
        return DEFAULT_ANALYTICS_RETENTION_DAYS
    return max(value, MIN_ANALYTICS_RETENTION_DAYS)


COMPLETED_KEEP_DAYS_CHOICES = (1, 3, 7, 14)
DEFAULT_COMPLETED_KEEP_DAYS = 3


def normalize_completed_keep_days(value) -> int:
    """Stored value -> one of the allowed choices; anything else reads as the default."""
    if isinstance(value, bool) or value not in COMPLETED_KEEP_DAYS_CHOICES:
        return DEFAULT_COMPLETED_KEEP_DAYS
    return value


@dataclass
class FollowupsConfig:
    """Issue #2672: how long the Completed section keeps closed follow-ups (days, 1/3/7/14)."""

    completed_keep_days: int = DEFAULT_COMPLETED_KEEP_DAYS


QUIET_MINUTES_MIN = 1
QUIET_MINUTES_MAX = 120
DEFAULT_QUIET_MINUTES = 10


def normalize_quiet_minutes(value) -> int:
    """Stored value -> whole minutes 1..120; anything else reads as the default."""
    if isinstance(value, bool) or not isinstance(value, int):
        return DEFAULT_QUIET_MINUTES
    if not QUIET_MINUTES_MIN <= value <= QUIET_MINUTES_MAX:
        return DEFAULT_QUIET_MINUTES
    return value


@dataclass
class AtAGlanceConfig:
    """Issue #2681: minutes without activity after which a working session is flagged quiet."""

    quiet_threshold_minutes: int = DEFAULT_QUIET_MINUTES


SUMMARIZER_MIN_SESSIONS = 1
SUMMARIZER_MAX_SESSIONS = 3
SUMMARIZER_DEFAULT_DAILY_LIMIT = 500
SUMMARIZER_MAX_DAILY_LIMIT = 100_000


def normalize_summarizer_sessions(value) -> int:
    """Stored value -> 1..3 sessions; anything else reads as 1."""
    if isinstance(value, bool) or not isinstance(value, int):
        return SUMMARIZER_MIN_SESSIONS
    return min(max(value, SUMMARIZER_MIN_SESSIONS), SUMMARIZER_MAX_SESSIONS)


def normalize_summarizer_daily_limit(value) -> int:
    """Stored value -> 1..100000 jobs per local day; anything else reads as the default."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        return SUMMARIZER_DEFAULT_DAILY_LIMIT
    return min(value, SUMMARIZER_MAX_DAILY_LIMIT)


@dataclass
class SummarizerConfig:
    """Issue #2723: the hidden summarizer project (off by default).

    ``enabled`` creates and runs the sessions, ``session_count`` is how many run (1..3),
    ``show_project`` is the debug view (the project and its sessions appear in the Portfolio),
    ``daily_limit`` caps the summary jobs per local day (issue #2724).
    """

    enabled: bool = False
    session_count: int = SUMMARIZER_MIN_SESSIONS
    show_project: bool = False
    daily_limit: int = SUMMARIZER_DEFAULT_DAILY_LIMIT
    use_headlines: bool = False  # issue #2732: show summary headlines instead of rule-based ones


@dataclass
class AppConfig:
    networking: NetworkingConfig = field(default_factory=NetworkingConfig)
    features: FeaturesConfig = field(default_factory=FeaturesConfig)
    proxy: ProxyConfig = field(default_factory=ProxyConfig)
    legion: LegionConfig = field(default_factory=LegionConfig)
    background_calls: BackgroundCallsConfig = field(default_factory=BackgroundCallsConfig)
    watchdog: WatchdogConfig = field(default_factory=WatchdogConfig)
    secrets: SecretsConfig = field(default_factory=SecretsConfig)
    pricing: PricingConfig = field(default_factory=PricingConfig)
    history_retention: HistoryRetentionConfig = field(default_factory=HistoryRetentionConfig)
    performance: PerformanceConfig = field(default_factory=PerformanceConfig)
    analytics: AnalyticsConfig = field(default_factory=AnalyticsConfig)
    followups: FollowupsConfig = field(default_factory=FollowupsConfig)
    at_a_glance: AtAGlanceConfig = field(default_factory=AtAGlanceConfig)
    summarizer: SummarizerConfig = field(default_factory=SummarizerConfig)

    @classmethod
    def from_dict(cls, data: dict) -> "AppConfig":
        networking_data = data.get("networking", {})
        networking = NetworkingConfig(
            allow_network_binding=networking_data.get("allow_network_binding", False),
            acknowledged_risk=networking_data.get("acknowledged_risk", False),
        )
        features_data = data.get("features", {})
        features = FeaturesConfig(
            skill_sync_enabled=features_data.get("skill_sync_enabled", True),
            disable_openai_responses_count_tokens_api=features_data.get(
                "disable_openai_responses_count_tokens_api", True
            ),
            streaming_text_enabled=features_data.get("streaming_text_enabled", True),
            max_subagents_per_session=features_data.get("max_subagents_per_session", 200),
            forward_subagent_text=features_data.get("forward_subagent_text", True),
            allow_background_agent=features_data.get("allow_background_agent", False),
            resume_batch_size=features_data.get("resume_batch_size", 10),
            resume_batch_delay_seconds=features_data.get("resume_batch_delay_seconds", 5),
            block_cross_session_messaging=features_data.get(
                "block_cross_session_messaging", True
            ),
            auto_mode_server_classifier=features_data.get(
                "auto_mode_server_classifier", True
            ),
            compact_minion_tree_rows=features_data.get(
                "compact_minion_tree_rows", True
            ),
            cross_project_messages_per_hour=features_data.get(
                "cross_project_messages_per_hour", 30
            ),
        )
        proxy_data = data.get("proxy", {})
        proxy = ProxyConfig(
            proxy_image=proxy_data.get("proxy_image", "claude-proxy:local"),
        )
        legion_data = data.get("legion", {})
        legion = LegionConfig(
            max_concurrent_minions=legion_data.get("max_concurrent_minions", 20),
        )
        bg_data = data.get("background_calls", {})
        background_calls = BackgroundCallsConfig(
            disable_auto_memory=bg_data.get("disable_auto_memory", True),
            disable_claudeai_mcp_servers=bg_data.get("disable_claudeai_mcp_servers", True),
            disable_background_tasks=bg_data.get("disable_background_tasks", True),
            disable_nonessential_traffic=bg_data.get("disable_nonessential_traffic", True),
            disable_cron=bg_data.get("disable_cron", True),
            disable_feedback_survey=bg_data.get("disable_feedback_survey", True),
            disable_telemetry=bg_data.get("disable_telemetry", True),
            subprocess_env_scrub=bg_data.get("subprocess_env_scrub", False),
            skip_version_check=bg_data.get("skip_version_check", True),
            dont_inherit_env=bg_data.get("dont_inherit_env", False),
        )
        watchdog_data = data.get("watchdog", {})
        idle_data = watchdog_data.get("idle", {})
        idle = IdleWatchdogConfig(
            enabled=idle_data.get("enabled", False),
            timeout_seconds=idle_data.get("timeout_seconds", 300),
        )
        error_rate_data = watchdog_data.get("error_rate", {})
        error_rate = ErrorRateWatchdogConfig(
            enabled=error_rate_data.get("enabled", False),
            min_calls=error_rate_data.get("min_calls", 10),
            threshold=error_rate_data.get("threshold", 0.6),
        )
        watchdog = WatchdogConfig(
            enabled=watchdog_data.get("enabled", False),
            poll_interval_seconds=watchdog_data.get("poll_interval_seconds", 60),
            idle=idle,
            error_rate=error_rate,
        )
        secrets_data = data.get("secrets", {})
        secrets = SecretsConfig(
            backend_override=secrets_data.get("backend_override", None),
            keyring_service_name=secrets_data.get("keyring_service_name", "cc_webui"),
        )
        pricing_data = data.get("pricing", {})
        pricing = PricingConfig.from_dict(pricing_data) if pricing_data else PricingConfig()
        hr_data = data.get("history_retention", {})
        history_retention = HistoryRetentionConfig(
            max_entries=hr_data.get("max_entries", 500),
            max_age_days=hr_data.get("max_age_days", 30),
            rotation_interval_seconds=hr_data.get("rotation_interval_seconds", 300),
            rotation_trigger_count=hr_data.get("rotation_trigger_count", 100),
            enabled=hr_data.get("enabled", True),
        )
        perf_data = data.get("performance", {})
        performance = PerformanceConfig(
            cold_scan_workers=perf_data.get("cold_scan_workers"),
            history_index_cache_max=perf_data.get("history_index_cache_max", 32),
            history_index_wait_s=perf_data.get("history_index_wait_s", 20.0),
            search_workers=perf_data.get("search_workers", 2),
            search_max_flights_per_session=perf_data.get("search_max_flights_per_session", 2),
        )
        analytics_data = data.get("analytics", {})
        analytics = AnalyticsConfig(
            history_backfill=bool(analytics_data.get("history_backfill", True)),
            retention_days=normalize_retention_days(
                analytics_data.get("retention_days", DEFAULT_ANALYTICS_RETENTION_DAYS)
            ),
        )
        followups_data = data.get("followups", {})
        followups = FollowupsConfig(
            completed_keep_days=normalize_completed_keep_days(
                followups_data.get("completed_keep_days", DEFAULT_COMPLETED_KEEP_DAYS)
            )
        )
        at_a_glance_data = data.get("at_a_glance", {})
        at_a_glance = AtAGlanceConfig(
            quiet_threshold_minutes=normalize_quiet_minutes(
                at_a_glance_data.get("quiet_threshold_minutes", DEFAULT_QUIET_MINUTES)
            )
        )
        summarizer_data = data.get("summarizer", {})
        summarizer = SummarizerConfig(
            enabled=summarizer_data.get("enabled") is True,
            session_count=normalize_summarizer_sessions(summarizer_data.get("session_count")),
            show_project=summarizer_data.get("show_project") is True,
            daily_limit=normalize_summarizer_daily_limit(summarizer_data.get("daily_limit")),
            use_headlines=summarizer_data.get("use_headlines") is True,
        )
        # Strip legacy key so next save cleans up old config files (migration handled by ProviderCatalogStore)
        data.pop("provider_catalog", None)
        return cls(
            networking=networking,
            features=features,
            proxy=proxy,
            legion=legion,
            background_calls=background_calls,
            watchdog=watchdog,
            secrets=secrets,
            pricing=pricing,
            history_retention=history_retention,
            performance=performance,
            analytics=analytics,
            followups=followups,
            at_a_glance=at_a_glance,
            summarizer=summarizer,
        )

    def to_dict(self) -> dict:
        return {
            "networking": {
                "_comment": (
                    "CAUTION: This exposes Claude Code to your local network,"
                    " potentially enabling remote access to untrusted users"
                ),
                "allow_network_binding": self.networking.allow_network_binding,
                "acknowledged_risk": self.networking.acknowledged_risk,
            },
            "features": {
                "skill_sync_enabled": self.features.skill_sync_enabled,
                "disable_openai_responses_count_tokens_api": (
                    self.features.disable_openai_responses_count_tokens_api
                ),
                "streaming_text_enabled": self.features.streaming_text_enabled,
                "max_subagents_per_session": self.features.max_subagents_per_session,
                "forward_subagent_text": self.features.forward_subagent_text,
                "allow_background_agent": self.features.allow_background_agent,
                "resume_batch_size": self.features.resume_batch_size,
                "resume_batch_delay_seconds": self.features.resume_batch_delay_seconds,
                "block_cross_session_messaging": self.features.block_cross_session_messaging,
                "auto_mode_server_classifier": self.features.auto_mode_server_classifier,
                "compact_minion_tree_rows": self.features.compact_minion_tree_rows,
                "cross_project_messages_per_hour": self.features.cross_project_messages_per_hour,
            },
            "proxy": {
                "proxy_image": self.proxy.proxy_image,
            },
            "legion": {
                "max_concurrent_minions": self.legion.max_concurrent_minions,
            },
            "background_calls": {
                "_comment": (
                    "Suppress ambient/background SDK API calls. All flags default ON"
                    " (suppression enabled) except dont_inherit_env (breaks Docker/proxy)."
                    " Per-session config can opt back in via auto_memory_mode, enable_claudeai_mcp_servers,"
                    " or extra_env."
                ),
                "disable_auto_memory": self.background_calls.disable_auto_memory,
                "disable_claudeai_mcp_servers": self.background_calls.disable_claudeai_mcp_servers,
                "disable_background_tasks": self.background_calls.disable_background_tasks,
                "disable_nonessential_traffic": self.background_calls.disable_nonessential_traffic,
                "disable_cron": self.background_calls.disable_cron,
                "disable_feedback_survey": self.background_calls.disable_feedback_survey,
                "disable_telemetry": self.background_calls.disable_telemetry,
                "subprocess_env_scrub": self.background_calls.subprocess_env_scrub,
                "skip_version_check": self.background_calls.skip_version_check,
                "dont_inherit_env": self.background_calls.dont_inherit_env,
            },
            "watchdog": {
                "_comment": "Session watchdog service. All defaults OFF — templates opt in.",
                "enabled": self.watchdog.enabled,
                "poll_interval_seconds": self.watchdog.poll_interval_seconds,
                "idle": {
                    "enabled": self.watchdog.idle.enabled,
                    "timeout_seconds": self.watchdog.idle.timeout_seconds,
                },
                "error_rate": {
                    "enabled": self.watchdog.error_rate.enabled,
                    "min_calls": self.watchdog.error_rate.min_calls,
                    "threshold": self.watchdog.error_rate.threshold,
                },
            },
            "secrets": {
                "backend_override": self.secrets.backend_override,
                "keyring_service_name": self.secrets.keyring_service_name,
            },
            "pricing": self.pricing.to_dict(),
            "history_retention": {
                "_comment": (
                    "Rotation policy for schedule_history.jsonl. Set enabled=false to disable "
                    "rotation (log grows unbounded). Metrics are maintained regardless."
                ),
                "max_entries": self.history_retention.max_entries,
                "max_age_days": self.history_retention.max_age_days,
                "rotation_interval_seconds": self.history_retention.rotation_interval_seconds,
                "rotation_trigger_count": self.history_retention.rotation_trigger_count,
                "enabled": self.history_retention.enabled,
            },
            "performance": {
                "_comment": (
                    "Issue #2030: cold_scan_workers = threads for O(file) history scans "
                    "(null = min(4, cpu_count)); history_index_cache_max = sessions whose "
                    "history index stays cached; history_index_wait_s = /history_index wait cap; "
                    "search_workers = threads of the separate whole-history search pool."
                ),
                "cold_scan_workers": self.performance.cold_scan_workers,
                "history_index_cache_max": self.performance.history_index_cache_max,
                "history_index_wait_s": self.performance.history_index_wait_s,
                "search_workers": self.performance.search_workers,
                "search_max_flights_per_session": self.performance.search_max_flights_per_session,
            },
            "analytics": {
                "_comment": (
                    "Issue #2437: history_backfill = rebuild Portfolio timeline history from "
                    "messages.jsonl in the background (false = off; stints API reports idle). "
                    "Issue #2619: retention_days = age limit for audit events and per-turn "
                    "usage (default 365, minimum 30)."
                ),
                "history_backfill": self.analytics.history_backfill,
                "retention_days": self.analytics.retention_days,
            },
            "followups": {
                "_comment": (
                    "Issue #2672: completed_keep_days = how long the Completed section keeps "
                    "closed follow-ups (1, 3, 7 or 14; default 3)."
                ),
                "completed_keep_days": self.followups.completed_keep_days,
            },
            "at_a_glance": {
                "_comment": (
                    "Issue #2681: quiet_threshold_minutes = minutes without activity after which "
                    "a working session is flagged quiet (hint only; 1 to 120, default 10)."
                ),
                "quiet_threshold_minutes": self.at_a_glance.quiet_threshold_minutes,
            },
            "summarizer": {
                "_comment": (
                    "Issue #2723: enabled = run the hidden summarizer project (off by default); "
                    "session_count = 1 to 3 sessions; show_project = debug view (the project "
                    "appears in the Portfolio, marked as system)."
                ),
                "enabled": self.summarizer.enabled,
                "session_count": self.summarizer.session_count,
                "show_project": self.summarizer.show_project,
                "daily_limit": self.summarizer.daily_limit,
                "use_headlines": self.summarizer.use_headlines,
            },
        }


def ensure_config_file(config_file: Path | None = None) -> Path:
    """Create config directory and file with safe defaults if missing.

    Returns the path to the config file.
    """
    config_file = config_file or default_config_file()
    if config_file.exists():
        return config_file

    config_file.parent.mkdir(parents=True, exist_ok=True)

    default_config = AppConfig()
    config_file.write_text(json.dumps(default_config.to_dict(), indent=2) + "\n")
    print(f"Created default config file: {config_file}")

    return config_file


def load_config(config_file: Path | None = None) -> AppConfig:
    """Load config from file. Returns safe defaults on malformed JSON."""
    config_file = config_file or default_config_file()
    try:
        data = json.loads(config_file.read_text())
        return AppConfig.from_dict(data)
    except (json.JSONDecodeError, ValueError) as e:
        print(f"Warning: Malformed config file at {config_file}: {e}")
        print("Using safe defaults (network binding disabled).")
        return AppConfig()
    except FileNotFoundError:
        return AppConfig()


def save_config(config: AppConfig, config_file: Path | None = None) -> None:
    """Save config to file.

    Issue #498: merges into the existing file rather than overwriting it outright
    — the config file is shared with the Frontend API, which owns the top-level
    "backend_connection" key (not a field of AppConfig at all) plus "networking"
    (AppConfig *does* carry its own NetworkingConfig, read-only, so Backend's own
    manual/remote startup can validate its own --host via check_network_binding —
    but that copy must never be round-tripped back into the shared file, or every
    Backend-triggered save silently reverts Frontend's live networking settings to
    whatever Backend happened to have loaded at its own startup). Holds a
    cross-process lock for the full read-modify-write so a concurrent Frontend
    save can't be silently dropped either (review finding).
    """
    config_file = config_file or default_config_file()
    with locked_config_write(config_file):
        try:
            existing = json.loads(config_file.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            existing = {}
        to_write = config.to_dict()
        to_write.pop("networking", None)  # Frontend-owned — never write back Backend's copy
        existing.update(to_write)
        atomic_write_text(config_file, json.dumps(existing, indent=2) + "\n")


class AppConfigManager:
    """Async wrapper around load_config/save_config with in-memory cache and write lock."""

    def __init__(self, config_file: Path | None = None):
        self._config_file = config_file or default_config_file()
        self._cache: AppConfig | None = None
        self._lock = asyncio.Lock()

    async def get_config(self) -> AppConfig:
        if self._cache is not None:
            return self._cache
        async with self._lock:
            if self._cache is None:
                self._cache = load_config(self._config_file)
            return self._cache

    async def save_config(self, config: AppConfig) -> None:
        async with self._lock:
            save_config(config, self._config_file)
            self._cache = config


def check_network_binding(host: str, config: AppConfig, config_file: Path | None = None) -> bool:
    """Validate that the host binding is permitted by config.

    Returns True if binding is allowed, False if blocked.
    Prints an error message when blocked.
    """
    config_file = config_file or default_config_file()
    if host in LOCALHOST_ADDRESSES:
        return True

    if config.networking.network_binding_allowed:
        return True

    print(f"""
ERROR: Network binding requires explicit configuration.

You attempted to start the server on interface: {host}

WARNING: This exposes Claude WebUI to your local network, potentially granting
anyone with network access full command execution privileges on your machine
with your credentials.

To enable network binding:

  1. Edit: ~/.config/cc_webui/config.json
  2. Set: "allow_network_binding": true
  3. Set: "acknowledged_risk": true
  4. Restart the server

File location: {config_file}
""")
    return False
