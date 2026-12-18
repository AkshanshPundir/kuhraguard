"""Kuhraguard Strands Agent orchestration with deterministic local fallback."""

from __future__ import annotations

import json
import math
import os
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any

from strands import Agent, tool

try:
    from strands_tools import current_time as strands_current_time
except ImportError:  # pragma: no cover - optional built-in tool
    strands_current_time = None

SEED_PATH = Path(__file__).resolve().parent / "data" / "ncr_winter_seed.json"
IST = timezone(timedelta(hours=5, minutes=30))


def load_seed_data() -> dict[str, Any]:
    """Load the NCR winter corridors and Rain Basera shelter dataset."""
    with SEED_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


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


def _now_ist_iso() -> str:
    return datetime.now(IST).isoformat(timespec="seconds")


@tool
def check_fog_corridor(corridor_id_or_query: str) -> dict[str, Any]:
    """Inspect winter fog visibility, train leg buffer, and operational status for an NCR corridor.

    Args:
        corridor_id_or_query: Corridor ID (e.g., 'COR-MRT-DEL'), region name, or route/train keyword.
    """
    data = load_seed_data()
    query = corridor_id_or_query.strip().lower()
    corridors = data.get("corridors", [])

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
            "message": "No matching transit corridor found in NCR winter seed.",
            "corridors": [],
        }

    primary = matches[0]
    vis = primary["visibility_m"]
    if vis < 100:
        action = "HOLD / BUFFER: Visibility below 100 m; activate station shelter routing."
    elif vis < 250:
        action = "CAUTION: Restricted signal visibility; maintain stated delay buffer."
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
    data = load_seed_data()
    shelters = data.get("shelters", [])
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
            # Fall back cleanly when local environment has partial/expired credentials.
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
    """Coordinate emergency cold-wave shelter assignment & transit assistance."""
    data = load_seed_data()
    corridors = data.get("corridors", [])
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
        assigned = min(
            open_regional,
            key=lambda s: _haversine_km(
                matched_corridor["lat"], matched_corridor["lon"], s["lat"], s["lon"]
            ),
        )

    mode = "deterministic_fallback"
    dispatch_note = (
        f"Assigned {passengers} stranded commuter(s) near {matched_corridor['name']} to "
        f"{assigned['name']} ({assigned['available_beds']} beds open, contact {assigned['contact']})."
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
                f"Reserved transit relief slot at {assigned['name']} ({assigned['address']})."
                if assigned
                else "Escalated capacity request to NCR Night Shelter Control Desk."
            ),
        ],
        "created_at": _now_ist_iso(),
    }
