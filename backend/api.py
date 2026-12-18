"""FastAPI backend for Kuhraguard Winter Fog Transit & Cold-Wave Relief."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.agent import (
    get_live_snapshot,
    reset_live_state,
    run_route_check,
    run_sos_dispatch,
)

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"

app = FastAPI(
    title="Kuhraguard API",
    description="Open-source Winter Fog Transit & Cold-Wave Relief API (Winter Hacks 2026).",
    version="0.2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class RouteCheckRequest(BaseModel):
    corridor_id: str | None = Field(default=None, description="Corridor ID such as COR-MRT-DEL")
    query: str | None = Field(default=None, description="Free-text corridor, region, or train leg")


class SosRequest(BaseModel):
    region: str = Field(default="Delhi-NCR", description="Target region: Delhi-NCR, Meerut, or Gurugram")
    corridor_id: str | None = Field(default=None, description="Optional corridor ID near commuter")
    passengers: int = Field(default=1, ge=1, le=50, description="Number of affected commuters")
    notes: str = Field(default="", max_length=400, description="Operational assistance notes")


@app.get("/health")
def health() -> dict[str, Any]:
    """Service health check endpoint."""
    snap = get_live_snapshot(mode="current", advance_tick=False)
    return {
        "status": "ok",
        "service": "kuhraguard-api",
        "version": "0.2.0",
        "agent_framework": "strands-agents",
        "corridor_count": len(snap["corridors"]),
        "shelter_count": len(snap["shelters"]),
        "telemetry_source": snap["source"],
        "tick": snap["tick"],
    }


@app.get("/corridors")
def get_corridors(
    region: str = Query(default="", description="Filter by region"),
    mode: str = Query(default="live_model", description="live_model | live_sensor | current"),
    tick: bool = Query(default=False, description="Advance live model or force sensor refresh"),
) -> dict[str, Any]:
    """List winter fog transit corridors using live model or real Open-Meteo sensor mode."""
    snap = get_live_snapshot(mode=mode, advance_tick=tick)
    corridors = snap["corridors"]
    region_norm = region.strip().lower()
    if region_norm and region_norm != "all":
        corridors = [c for c in corridors if c["region"].lower() == region_norm]

    return {
        "mode": snap["mode"],
        "source": snap["source"],
        "tick": snap["tick"],
        "updated_at": snap["updated_at"],
        "count": len(corridors),
        "severe_count": sum(1 for c in corridors if c["status"] == "severe"),
        "caution_count": sum(1 for c in corridors if c["status"] == "caution"),
        "clear_count": sum(1 for c in corridors if c["status"] == "clear"),
        "corridors": corridors,
    }


@app.get("/shelters")
def get_shelters(
    region: str = Query(default="", description="Filter by region"),
    needs_blankets: bool = Query(default=False, description="Only shelters needing blankets"),
    available_only: bool = Query(default=False, description="Only shelters with available_beds > 0"),
    mode: str = Query(default="current", description="live_model | live_sensor | current"),
) -> dict[str, Any]:
    """List Rain Basera relief shelters with live beds and blanket counts."""
    snap = get_live_snapshot(mode=mode, advance_tick=False)
    shelters = snap["shelters"]
    region_norm = region.strip().lower()

    filtered = []
    for shelter in shelters:
        if region_norm and region_norm != "all" and shelter["region"].lower() != region_norm:
            continue
        if needs_blankets and not shelter.get("needs_blankets", False):
            continue
        if available_only and shelter.get("available_beds", 0) <= 0:
            continue
        filtered.append(shelter)

    filtered.sort(key=lambda s: s.get("available_beds", 0), reverse=True)
    return {
        "count": len(filtered),
        "total_available_beds": sum(s.get("available_beds", 0) for s in filtered),
        "total_blankets_needed": sum(s.get("blankets_needed", 0) for s in filtered),
        "shelters": filtered,
        "updated_at": snap["updated_at"],
    }


@app.post("/route-check")
def route_check(payload: RouteCheckRequest) -> dict[str, Any]:
    """Evaluate a transit corridor and surface nearest open Rain Basera shelter."""
    lookup = (payload.corridor_id or payload.query or "").strip()
    if not lookup:
        raise HTTPException(status_code=422, detail="Provide corridor_id or query.")

    result = run_route_check(lookup)
    if not result["found"]:
        raise HTTPException(status_code=404, detail=result["message"])
    return result


@app.post("/sos")
def sos_assist(payload: SosRequest) -> dict[str, Any]:
    """Trigger immediate cold-wave shelter assignment & update live shelter bed availability."""
    return run_sos_dispatch(
        region=payload.region,
        corridor_id=payload.corridor_id,
        passengers=payload.passengers,
        notes=payload.notes,
    )


@app.post("/reset")
def reset_telemetry() -> dict[str, Any]:
    """Reset live in-memory telemetry back to the baseline winter seed."""
    return reset_live_state()


if FRONTEND_DIR.exists():
    @app.get("/", include_in_schema=False)
    def serve_index() -> FileResponse:
        return FileResponse(FRONTEND_DIR / "index.html")

    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
