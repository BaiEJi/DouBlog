"""Optional Pulse tuning, independent of DouBlog's shared database configuration."""

import os

from pydantic import BaseModel, Field


class PulseSettings(BaseModel):
    prober_enabled: bool = True
    prober_tick_seconds: float = Field(default=1.0, ge=0.2)
    prober_concurrency: int = Field(default=200, ge=1, le=2000)
    result_retention_hours: int = Field(default=24, ge=1)
    stats_retention_days: int = Field(default=365, ge=1)
    maintenance_interval_seconds: int = Field(default=600, ge=10)
    idempotency_ttl_seconds: int = Field(default=86400, ge=60)

    @classmethod
    def from_env(cls):
        return cls.model_validate({
            field: os.environ[key]
            for field in cls.model_fields
            if (key := "PULSE_" + field.upper()) in os.environ
        })
