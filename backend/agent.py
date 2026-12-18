"""Kuhraguard Strands Agent orchestration with live NCR telemetry & deterministic fallback."""

from __future__ import annotations

import copy
import json
import math
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
from strands import Agent, tool

try:
    from strands_tools import current_time as strands_current_time
except ImportError:  # pragma: no cover - optional built-in tool
    strands_current_time = None

SEED_PATH = Path(__file__).resolve().parent / "data" / "ncr_winter_seed.json"
IST = timezone(timedelta(hours=5, minutes=30))
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"

_STATE_LOCK = threading.Lock()
_LIVE_STATE: dict[str, Any] = {
    "initialized": False,
    "corridors": [],
    "shelters": [],
    "tick": 0,
    "last_sensor_sync": 0.0,
    "sensor_source": "seed",
}


def load_seed_data() -> dict[str, Any]:
    """Load the NCR winter corridors and Rain Basera shelter seed dataset."""
    with SEED_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def _now_ist_iso() -> str:
    return datetime.now(IST).isoformat(timespec="seconds")


def _classify_visibility(vis_m: int) -> tuple[str, str, int]:
    """Derive transit status, label, and delay buffer minutes from visibility in meters."""
    if vis_m < 100:
        buffer_min = max(35, min(60, round(55 - vis_m * 0.15)))
        return "severe", "Severe Disruption", buffer_min
    if vis_m < 250:
        buffer_min = max(15, min(34, round(36 - vis_m * 0.08)))
        return "caution", "Fog Delay", buffer_min
    if vis_m < 1000:
        buffer_min = max(5, min(14, round(15 - vis_m * 0.01)))
        return "caution", "Light Mist", buffer_min
    return "clear", "Clear / Open", 0


def _ensure_live_state_locked() -> None:
    if _LIVE_STATE["initialized"]:
        return
    seed = load_seed_data()
    _LIVE_STATE["corridors"] = copy.deepcopy(seed.get("corridors", []))
    _LIVE_STATE["shelters"] = copy.deepcopy(seed.get("shelters", []))
    _LIVE_STATE["tick"] = 0
    _LIVE_STATE["initialized"] = True


def reset_live_state() -> dict[str, Any]:
    """Reset in-memory corridors and shelters back to the seed dataset."""
    with _STATE_LOCK:
        _LIVE_STATE["initialized"] = False
        _LIVE_STATE["last_sensor_sync"] = 0.0
        _LIVE_STATE["sensor_source"] = "seed"
        _ensure_live_state_locked()
        return {
            "reset": True,
            "corridors": len(_LIVE_STATE["corridors"]),
            "shelters": len(_LIVE_STATE["shelters"]),
            "updated_at": _now_ist_iso(),
        }


def _sync_open_meteo_locked(force: bool = False) -> None:
    """Fetch live visibility (m) for all NCR corridors from Open-Meteo (zero API keys)."""
    now = time.monotonic()
    if not force and (now - _LIVE_STATE["last_sensor_sync"]) < 45.0:
        return

    corridors = _LIVE_STATE["corridors"]
    if not corridors:
        return

    lats = ",".join(str(c["lat"]) for c in corridors)
    lons = ",".join(str(c["lon"]) for c in corridors)
    try:
        resp = httpx.get(
            OPEN_METEO_URL,
            params={
                "latitude": lats,
                "longitude": lons,
                "current": "visibility",
                "timezone": "Asia/Kolkata",
            },
            timeout=4.0,
        )
        resp.raise_for_status()
        payload = resp.json()
        records = payload if isinstance(payload, list) else [payload]

        for corridor, rec in zip(corridors, records):
            vis_val = rec.get("current", {}).get("visibility")
            if vis_val is None:
                continue
            vis_m = max(10, int(round(float(vis_val))))
            status, label, delay_buf = _classify_visibility(vis_m)
            corridor["visibility_m"] = vis_m
            corridor["status"] = status
            corridor["status_label"] = label
            corridor["delay_buffer_min"] = delay_buf
            corridor["telemetry_source"] = "open-meteo-live"

        _LIVE_STATE["last_sensor_sync"] = now
        _LIVE_STATE["sensor_source"] = "open-meteo-live"
    except Exception:
        # Keep existing values when offline/sandboxed.
        _LIVE_STATE["sensor_source"] = "seed-fallback"


def _step_live_model_locked() -> None:
    """Advance the live winter fog wave and shelter occupancy simulation by one tick."""
    _LIVE_STATE["tick"] += 1
    tick = _LIVE_STATE["tick"]

    for idx, corridor in enumerate(_LIVE_STATE["corridors"]):
        phase = tick * 0.55 + idx * 0.9
        base_vis = corridor.get("_base_vis", corridor["visibility_m"])
        corridor["_base_vis"] = base_vis
        wave = math.sin(phase) * 0.35 + math.cos(phase * 0.5) * 0.15
        vis_m = max(35, min(1400, int(round(base_vis * (1.0 + wave)))))
        status, label, delay_buf = _classify_visibility(vis_m)
        corridor["visibility_m"] = vis_m
        corridor["status"] = status
        corridor["status_label"] = label
        corridor["delay_buffer_min"] = delay_buf
        corridor["telemetry_source"] = "live-fog-model"

    for idx, shelter in enumerate(_LIVE_STATE["shelters"]):
        if (tick + idx) % 2 == 0:
            delta = 1 if ((tick + idx) % 4 == 0) else -1
            new_beds = max(0, min(shelter["total_beds"], shelter["available_beds"] + delta))
            shelter["available_beds"] = new_beds
        if shelter["blankets_in_stock"] > 0 and (tick + idx) % 3 == 0:
            shelter["blankets_in_stock"] = max(0, shelter["blankets_in_stock"] - 1)
            if shelter["blankets_in_stock"] < 40 and shelter["blankets_needed"] == 0:
                shelter["blankets_needed"] = 10
                shelter["needs_blankets"] = True

    _LIVE_STATE["sensor_source"] = "live-fog-model"


def get_live_snapshot(mode: str = "live_model", advance_tick: bool = False) -> dict[str, Any]:
    """Return current live corridors & shelters for 'live_model', 'live_sensor', or 'seed'."""
    with _STATE_LOCK:
        _ensure_live_state_locked()
        if mode == "live_sensor":
            _sync_open_meteo_locked(force=advance_tick)
        elif mode == "live_model" and advance_tick:
            _step_live_model_locked()

        return {
            "mode": mode,
            "tick": _LIVE_STATE["tick"],
            "source": _LIVE_STATE["sensor_source"],
            "corridors": copy.deepcopy(_LIVE_STATE["corridors"]),
            "shelters": copy.deepcopy(_LIVE_STATE["shelters"]),
            "updated_at": _now_ist_iso(),
        }


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculate great-circle distance in kilometers between two coordinates."""
    radius_km = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lon / 2) ** 2
    )
    return 2 * radius_km * math.asin(math.sqrt(a))


@tool
def check_fog_corridor(corridor_id_or_query: str) -> dict[str, Any]:
    """Inspect winter fog visibility, train leg buffer, and operational status for an NCR corridor.

    Args:
        corridor_id_or_query: Corridor ID (e.g., 'COR-MRT-DEL'), region name, or route/train keyword.
    """
    snapshot = get_live_snapshot(mode="current", advance_tick=False)
    query = corridor_id_or_query.strip().lower()
    corridors = snapshot["corridors"]

    exact = [c for c in corridors if c["id"].lower() == query]
    matches = exact or [
        c
        for c in corridors
        if query in c["id"].lower()
        or query in c["name"].lower()
        or query in c["region"].lower()
        or query in c["train_leg"].lower()
        or query in c["origin"].lower()
        or query in c["destination"].lower()
    ]

    if not matches:
        return {
            "found": False,
            "query": corridor_id_or_query,
            "message": "No matching transit corridor found in NCR winter telemetry.",
            "corridors": [],
        }

    primary = matches[0]
    vis = primary["visibility_m"]
    if vis < 100:
        action = "HOLD / BUFFER: Visibility below 100 m; activate station shelter routing."
    elif vis < 250:
        action = "CAUTION: Restricted signal visibility; maintain stated delay buffer."
    elif vis < 1000:
        action = "ADVISORY: Light mist conditions; maintain minor sectional headway buffer."
    else:
        action = "NORMAL: Corridor visibility clear; standard headway applies."

    return {
        "found": True,
        "corridor": primary,
        "matches": matches,
        "operational_action": action,
        "checked_at": _now_ist_iso(),
    }


@tool
def find_shelters(
    region: str = "",
    needs_blankets: bool = False,
    available_only: bool = True,
) -> dict[str, Any]:
    """Find Rain Basera cold-wave relief shelters across Delhi-NCR, Meerut, and Gurugram.

    Args:
        region: Optional region filter ('Delhi-NCR', 'Meerut', 'Gurugram', or empty for all).
        needs_blankets: When True, return only shelters requiring blanket replenishment.
        available_only: When True, return only shelters with available_beds > 0.
    """
    snapshot = get_live_snapshot(mode="current", advance_tick=False)
    shelters = snapshot["shelters"]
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
        "checked_at": _now_ist_iso(),
    }


def _has_llm_credentials() -> bool:
    """Detect whether an LLM provider credential is configured for Strands."""
    llm_env_vars = (
        "AWS_ACCESS_KEY_ID",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_PROFILE",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
    )
    return any(bool(os.getenv(var)) for var in llm_env_vars)


def create_kuhraguard_agent() -> Agent:
    """Construct the Strands Agent configured with Kuhraguard transit & shelter tools."""
    tools: list[Any] = [check_fog_corridor, find_shelters]
    if strands_current_time is not None:
        tools.append(strands_current_time)

    return Agent(
        system_prompt=(
            "You are Kuhraguard Transit & Relief Dispatch, an operational assistant for "
            "Delhi-NCR winter fog rail corridors and Rain Basera night shelters. "
            "Always ground advisories in check_fog_corridor and find_shelters tool outputs. "
            "Be concise, factual, and prioritize commuter safety and warm shelter routing."
        ),
        tools=tools,
    )


def _deterministic_route_advisory(
    corridor: dict[str, Any],
    nearby_shelters: list[dict[str, Any]],
) -> str:
    """Build a crisp, deterministic route advisory without requiring an external LLM."""
    vis = corridor["visibility_m"]
    buf = corridor["delay_buffer_min"]
    leg = corridor["train_leg"]
    if nearby_shelters:
        top = nearby_shelters[0]
        shelter_note = (
            f"Nearest open shelter: {top['name']} "
            f"({top['available_beds']} beds open, {top['blankets_in_stock']} blankets in stock)."
        )
    else:
        shelter_note = "No open shelter beds available in immediate region; escalate to DUSIB control room."

    if vis < 100:
        level = "Severe fog hold advisory"
    elif vis < 250:
        level = "Fog delay caution"
    elif vis < 1000:
        level = "Light mist advisory"
    else:
        level = "Corridor operating clear"

    return (
        f"{level} for {corridor['name']} ({leg}): visibility {vis} m, "
        f"recommended schedule buffer +{buf} min. {corridor['advisory']} {shelter_note}"
    )


def run_route_check(corridor_id_or_query: str) -> dict[str, Any]:
    """Run a fog corridor route check via Strands Agent when configured, else deterministic fallback."""
    corridor_res = check_fog_corridor(corridor_id_or_query)
    if not corridor_res["found"]:
        return {
            "found": False,
            "mode": "deterministic_fallback",
            "message": corridor_res["message"],
            "corridor": None,
            "nearby_shelters": [],
            "advisory_summary": corridor_res["message"],
            "checked_at": _now_ist_iso(),
        }

    corridor = corridor_res["corridor"]
    shelters_res = find_shelters(region=corridor["region"], available_only=True)
    nearby = sorted(
        shelters_res["shelters"],
        key=lambda s: _haversine_km(corridor["lat"], corridor["lon"], s["lat"], s["lon"]),
    )
    if not nearby:
        all_open = find_shelters(region="", available_only=True)["shelters"]
        nearby = sorted(
            all_open,
            key=lambda s: _haversine_km(corridor["lat"], corridor["lon"], s["lat"], s["lon"]),
        )[:3]

    mode = "deterministic_fallback"
    advisory_summary = _deterministic_route_advisory(corridor, nearby)

    if _has_llm_credentials():
        try:
            agent = create_kuhraguard_agent()
            prompt = (
                f"Evaluate corridor '{corridor['id']}' ({corridor['name']}) and list the best "
                f"nearest open Rain Basera shelter in {corridor['region']}. Keep under 3 sentences."
            )
            result = agent(prompt)
            text = str(result).strip()
            if text:
                advisory_summary = text
                mode = "strands_agent"
        except Exception:
            mode = "deterministic_fallback"

    return {
        "found": True,
        "mode": mode,
        "corridor": corridor,
        "operational_action": corridor_res["operational_action"],
        "recommended_buffer_min": corridor["delay_buffer_min"],
        "nearby_shelters": nearby[:3],
        "advisory_summary": advisory_summary,
        "checked_at": _now_ist_iso(),
    }


def run_sos_dispatch(
    region: str = "Delhi-NCR",
    corridor_id: str | None = None,
    passengers: int = 1,
    notes: str = "",
) -> dict[str, Any]:
    """Coordinate emergency cold-wave shelter assignment & update live bed counts."""
    snapshot = get_live_snapshot(mode="current", advance_tick=False)
    corridors = snapshot["corridors"]
    matched_corridor = None
    if corridor_id:
        for item in corridors:
            if item["id"].lower() == corridor_id.strip().lower():
                matched_corridor = item
                break
    if matched_corridor is None:
        regional = [c for c in corridors if c["region"].lower() == region.strip().lower()]
        matched_corridor = min(regional, key=lambda c: c["visibility_m"]) if regional else corridors[0]

    open_regional = find_shelters(region=region, available_only=True)["shelters"]
    if not open_regional:
        open_regional = find_shelters(region="", available_only=True)["shelters"]

    assigned = None
    if open_regional:
        assigned_candidate = min(
            open_regional,
            key=lambda s: _haversine_km(
                matched_corridor["lat"], matched_corridor["lon"], s["lat"], s["lon"]
            ),
        )
        with _STATE_LOCK:
            _ensure_live_state_locked()
            for live_shelter in _LIVE_STATE["shelters"]:
                if live_shelter["id"] == assigned_candidate["id"]:
                    taken = min(passengers, live_shelter["available_beds"])
                    live_shelter["available_beds"] = max(0, live_shelter["available_beds"] - taken)
                    assigned = copy.deepcopy(live_shelter)
                    break

    mode = "deterministic_fallback"
    dispatch_note = (
        f"Assigned {passengers} stranded commuter(s) near {matched_corridor['name']} to "
        f"{assigned['name']} ({assigned['available_beds']} beds remaining, contact {assigned['contact']})."
        if assigned
        else f"No open shelter beds found; alert DUSIB central winter control for {region}."
    )
    if assigned and assigned.get("needs_blankets"):
        dispatch_note += (
            f" Flagged blanket replenishment: {assigned['blankets_needed']} blankets needed."
        )

    if _has_llm_credentials():
        try:
            agent = create_kuhraguard_agent()
            prompt = (
                f"SOS cold-wave request in region '{region}' near corridor '{matched_corridor['id']}' "
                f"for {passengers} passenger(s). Notes: '{notes}'. Recommend immediate shelter routing "
                "using the tools in 2 concise sentences."
            )
            text = str(agent(prompt)).strip()
            if text:
                dispatch_note = text
                mode = "strands_agent"
        except Exception:
            mode = "deterministic_fallback"

    sos_stamp = datetime.now(IST).strftime("%H%M%S")
    return {
        "sos_id": f"SOS-{sos_stamp}",
        "status": "dispatched",
        "mode": mode,
        "region": region,
        "passengers": passengers,
        "notes": notes,
        "nearest_corridor": matched_corridor,
        "assigned_shelter": assigned,
        "dispatch_summary": dispatch_note,
        "dispatch_steps": [
            f"Logged priority cold-wave SOS for {passengers} commuter(s) in {region}.",
            f"Verified corridor visibility on {matched_corridor['name']} ({matched_corridor['visibility_m']} m).",
            (
                f"Reserved transit relief slot at {assigned['name']} ({assigned['address']}); "
                f"{assigned['available_beds']} beds remaining."
                if assigned
                else "Escalated capacity request to NCR Night Shelter Control Desk."
            ),
        ],
        "created_at": _now_ist_iso(),
    }
