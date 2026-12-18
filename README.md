# Kuhraguard

**Winter Fog Transit & Cold-Wave Relief Platform**  
Built for **AWS Builder Center Winter Hacks 2026** — Team **Desi_Boyz**

Kuhraguard connects NCR commuters, transit coordinators, and winter relief desks during severe winter fog events across **Delhi-NCR**, **Meerut**, and **Gurugram**. It pairs corridor visibility and rail delay buffers with live **Rain Basera** night-shelter bed and blanket availability on an interactive MapLibre map — using **100% open-source tooling and zero paid API keys**.

---

## Architecture

```text
+-------------------------------------------------------------------+
| Frontend (Tabler @1.2.0 + MapLibre GL JS v5.24.2 + OSM Tiles)     |
| - Slim 56px operational header (Region filter + SOS Assist)       |
| - Transit Corridor Status table + one-click Check Route           |
| - Rain Basera Relief Shelters table + live capacity/blanket chips |
+---------------------------------+---------------------------------+
                                  | HTTP / JSON (CORS enabled)
+---------------------------------v---------------------------------+
| FastAPI Backend (backend/api.py)                                  |
| - GET  /health       - GET  /corridors     - GET  /shelters       |
| - POST /route-check  - POST /sos                                  |
+---------------------------------+---------------------------------+
                                  |
+---------------------------------v---------------------------------+
| AWS Open-Source Strands Agent (backend/agent.py)                  |
| - @tool check_fog_corridor                                        |
| - @tool find_shelters                                             |
| - Optional strands_tools.current_time                             |
| - Deterministic local fallback when no LLM credentials are set    |
+---------------------------------+---------------------------------+
                                  |
+---------------------------------v---------------------------------+
| Seed Dataset (backend/data/ncr_winter_seed.json)                  |
| - Meerut-Delhi, Anand Vihar, & Delhi-Gurugram rail/RRTS legs      |
| - Rain Basera shelters (beds, blankets in stock/needed, lat/lon)  |
+-------------------------------------------------------------------+
```

### AWS Open-Source Alignment (`strands-agents`)
- Uses AWS open-source **`strands-agents`** (`Agent`, `@tool`) and **`strands-agents-tools`** as the orchestration layer in [backend/agent.py](backend/agent.py).
- Exposes domain tools `check_fog_corridor` and `find_shelters` to the Strands Agent so an LLM (such as Amazon Bedrock when AWS credentials are present) can reason over corridor visibility and nearest shelter routing.
- Automatically falls back to a deterministic tool-backed advisory engine when running offline or without paid LLM keys, ensuring predictable, zero-cost hackathon demos.

---

## Quick Start (Windows PowerShell & WSL Ubuntu)

### Prerequisites
- Python 3.11+ (tested on Python 3.14)
- No paid API keys required

### 1. Clone & Create Virtual Environment

**Windows (PowerShell):**
```powershell
git clone https://github.com/AkshanshPundir/kuhraguard.git
cd kuhraguard
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

**WSL Ubuntu / Linux / macOS:**
```bash
git clone https://github.com/AkshanshPundir/kuhraguard.git
cd kuhraguard
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Run Locally (Full Strands + FastAPI Mode)
```bash
uvicorn backend.api:app --reload
```
Open **`http://127.0.0.1:8000`** in your browser. FastAPI serves both the API endpoints and the Tabler + MapLibre frontend from the same origin.

### 3. Live GitHub Pages Deployment
Pushing to `main` automatically triggers [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml), publishing the site to:
- **`https://akshanshpundir.github.io/kuhraguard/`**

When hosted statically on GitHub Pages without a backend URL, [frontend/app.js](frontend/app.js) automatically loads `data/ncr_winter_seed.json` and runs the deterministic corridor, shelter, and SOS dispatch logic in-browser. To connect the GitHub Pages site to a live FastAPI + Strands Agents server, append `?api=https://your-fastapi-host` to the URL.

---

## API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Service health check and seed dataset counts |
| `GET` | `/corridors?region=` | List transit corridors filtered by `Delhi-NCR`, `Meerut`, or `Gurugram` |
| `GET` | `/shelters?region=&needs_blankets=&available_only=` | Filter Rain Basera shelters by region, blanket need, and `available_beds > 0` |
| `POST` | `/route-check` | Run Strands `@tool` corridor check + nearest open shelter recommendation |
| `POST` | `/sos` | Dispatch cold-wave SOS relief assignment to the nearest open shelter |

---

## 3-Minute Demo Script (Winter Hacks 2026)

1. **0:00 – 0:35 | Problem & Editorial Workspace Overview**  
   Open `http://127.0.0.1:8000`. Highlight the Winter Hacks editorial layout: crisp corridor visibility (`m`), delay buffers (`+min`), Rain Basera shelter beds/blankets, and the live OpenStreetMap + MapLibre corridor map with zero paid keys.
2. **0:35 – 1:25 | Corridor Triage & Strands `Check Route`**  
   Click **Meerut** in the navbar region filter to focus on the `Meerut-Delhi Namo Bharat & Rail` corridor (`65 m` visibility, `+45 min` buffer). Click **`Check Route`** (`POST /route-check`) to show the Strands tool advisory and auto-focused map popup surfacing the nearest open shelter.
3. **1:25 – 2:15 | Rain Basera Relief Filtering**  
   Switch back to **All NCR**. Toggle **`Needs Blankets`** and **`Beds Available > 0`** in the Rain Basera table (`GET /shelters`) to pinpoint shelters that have open beds *and* require urgent blanket restocking (e.g., *Anand Vihar ISBT Block-B*, *Meerut City Bhainsali*). Click a row to pan the MapLibre map directly to the shelter pin.
4. **2:15 – 3:00 | Cold-Wave SOS Dispatch**  
   Click **`SOS Assist`** in the top-right navbar, select **Delhi-NCR** for `2` commuters stranded at Anand Vihar, and submit (`POST /sos`). Show the instant dispatch receipt (`SOS-...`), step-by-step shelter reservation log, and map pin highlight.

---

## Repository Structure

```text
kuhraguard-oss/
├── backend/
│   ├── __init__.py
│   ├── agent.py                  # Strands Agent (@tool definitions + deterministic fallback)
│   ├── api.py                    # FastAPI app + CORS + static frontend mount
│   └── data/
│       └── ncr_winter_seed.json  # NCR fog corridors, train legs & Rain Basera shelters
├── frontend/
│   ├── index.html                # Tabler layout + MapLibre GL JS CDN
│   ├── style.css                 # Winter Hacks editorial blue/white theme
│   └── app.js                    # Interactive map, filters, route-check & SOS modal
├── .gitignore
├── requirements.txt
└── README.md
```
