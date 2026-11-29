# Architecture Decision Log

This document records all significant architectural decisions for the Scene Atlas project. Each decision is numbered, dated, and includes context, the decision itself, and consequences.

---

## ADR-001: Hash-sharded filesystem for image storage

**Date:** 2025-01 (initial design)
**Status:** Accepted

**Context:** We need to store potentially 100k+ images. Storing them flat in one directory causes filesystem performance degradation. We also want the option to migrate to S3/MinIO later.

**Decision:** Use an `ImageStore` abstraction with a hash-sharded directory layout: `base_dir/ab/cd/abcdef1234.jpg`. Images are keyed by UUID, not by author/path. The DB stores `storage_key` and `thumbnail_key` referencing the store — never raw filesystem paths.

**Consequences:**
- Max ~256 entries per shard directory; scales to O(100k+) images
- Decouples logical metadata (author, tags) from physical storage
- All file serving goes through API endpoints, not static mounts
- Storage interface (`put`, `get_path`, `delete`, `exists`) is swappable to S3 later
- Deleting an image from the DB doesn't automatically clean up the store (must call `ImageStore.delete`)

---

## ADR-002: SQLite for relational data, LanceDB for vectors

**Date:** 2025-01 (initial design)
**Status:** Accepted (migrated from Qdrant to LanceDB, 2026-03)

**Context:** We need relational storage for images, tags, image groups, and import jobs. We also need similarity search over CLIP embeddings.

**Decision:** Use SQLite (via SQLAlchemy) for all relational data and LanceDB for vector embeddings. They are separate stores with `image_id` as the join key. (Originally used Qdrant; migrated to LanceDB for simpler dependency management — LanceDB is a pure Python/Rust library with no separate server process.)

**Consequences:**
- SQLite is zero-config, single-file, good enough for a single-user desktop tool
- LanceDB runs as a disk-backed, memory-mapped local instance (no Docker or server process required)
- Semantic search queries LanceDB first (returns image IDs), then hydrates from SQLite
- If LanceDB is unavailable, text/filter search still works; only semantic search degrades

---

## ADR-003: Prefect for flow orchestration

**Date:** 2025-01 (initial design)
**Status:** Superseded by ADR-012

**Context:** Image ingestion is a multi-step pipeline (parse metadata, copy to store, generate thumbnails, extract colors, generate CLIP embeddings, save to DB, save to vector DB). We need observability, retries, and async execution.

**Decision:** Use Prefect 3 with a Docker-hosted server (Postgres + Redis backend). Flows are defined in `backend/flows/` and can be run directly (for dev/CLI) or submitted as deployments (for async execution via workers).

**Consequences:** *(historical — see ADR-012 for current architecture)*
- `process_single_image` is a Prefect `@flow`; sub-steps are `@task`s with retry support
- Prefect server provides a UI at `localhost:4200` for monitoring flow runs
- Docker Compose runs: Prefect server, Prefect services, Prefect worker, Postgres, Redis, vector DB

---

## ADR-004: CLIP ViT-B/32 for semantic search

**Date:** 2025-01 (initial design)
**Status:** Accepted

**Context:** We want users to search battlemaps by visual/semantic description (e.g. "dark forest with river").

**Decision:** Use OpenAI's CLIP ViT-B/32 model (via HuggingFace transformers). Images are encoded to 512-dim vectors at ingest time; text queries are encoded at search time. Both project into the same embedding space.

**Consequences:**
- **Update:** Model sizes have changed. See ADR-014/016/017 for the current multi-model architecture (250 MB -- 1 GB ONNX files).
- Model is ~600MB, loaded once at startup (lazy singleton via `get_clip_service()`)
- Runs on CPU by default; `inference_device` setting supports GPU acceleration (CUDA, DirectML, CoreML) — see `design/gpu-acceleration.md`
- Each image ingest generates one embedding; stored in LanceDB
- Cosine similarity is used for matching (configured in LanceDB table)

---

## ADR-005: DB-driven tag vocabulary with alias support

**Date:** 2025-01
**Status:** Accepted

**Context:** We need to extract meaningful tags from battlemap filenames. Hardcoded tag patterns are brittle and hard to extend.

**Decision:** Tag categories and their vocabularies are stored in the `TagCategory` table and seeded at startup from a canonical JSON file (`backend/app/data/tag_vocabulary.json`). Each entry can be a plain string or an object with aliases: `{"value": "rain", "aliases": ["rainy", "raining"]}`. The `ImageParser` loads these from DB to build its vocabulary lookup.

**Consequences:**
- Adding new tag words requires updating the JSON vocabulary file (or using the Tag Management UI)
- Aliases resolve to canonical values (e.g. "rainy" → "rain")
- Tags are categorized (lighting, season, weather, environment, features, state, theme, population, perspective, style) enabling faceted filtering
- Filter logic: OR within same category, AND across categories
- Genre packs (Common, Fantasy, Sci-Fi, Cyberpunk, Horror, Historical) allow selective vocabulary import via Settings

---

## ADR-006: Image group detection — two-pass approach

**Date:** 2025-02
**Status:** Accepted

**Context:** Battlemaps are often distributed as image groups (same map, different lighting/weather/grid). We need to detect groups from folder structure and/or filename prefixes. Folder hierarchies vary widely across different map creators.

**Decision:** Use a two-pass approach in `ImageParser.group_files()`:

1. **Folder-based detection (pass 1):** The parser checks if the path has enough depth (3+ parts) and assigns a `group_from_folder` flag. After pass 1, a merge step detects when the top-level folder is actually the image group (not the author) — signalled by a subfolder name matching the top folder.

2. **Prefix-based merging (pass 2):** For files where the parser couldn't find a group folder, files are sorted alphabetically and merged by common filename prefix (minimum 6 chars, trimmed to word boundaries). Merging only happens within the same parent folder.

**Author inference:**
- Folder-based group found → author is the folder above the group folder
- No group folder found → author is the top-level folder in the relative path
- All intermediate folders are generic → top folder IS the group, author is unknown
- Flat files (no folders) → author is unknown (user fills in during import)

**Consequences:**
- Handles common structures: `author/group/file`, `group/subgroup/file`, `group/generic/generic/file`
- Generic folders (resolution, grid, format names) are skipped when searching for the group folder
- The merge step correctly combines `GroupName 30x30/Eerie/{files}` + `GroupName 30x30/Abandoned Campsite/{files}` into one group
- When author can't be inferred, it's `None` and the user provides it during import preview

---

## ADR-007: Web import uses Prefect deployments for all processing

**Date:** 2025-02
**Status:** Superseded by ADR-012

**Context:** The web import needs two data processing phases: (1) analysing uploaded files to detect image groups, and (2) processing confirmed groups through the full ingestion pipeline. Both should be orchestrated through Prefect for observability, retries, and scalability.

**Decision:** Two Prefect deployments handle web import processing: `analyse_upload` (synchronous) and `process_import_group` (async fire-and-forget).

**Consequences:** *(historical — see ADR-012 for current architecture)*
- Prefect provided observability and retry support
- Required Docker infrastructure (Prefect server, Postgres, Redis) plus a local worker
- Added ~2-5s latency to uploads due to worker polling

---

## ADR-008: Frontend architecture — React + Vite + Tailwind

**Date:** 2025-01 (initial design)
**Status:** Accepted

**Context:** Need a responsive gallery UI with filtering, search, and image viewing.

**Decision:** React 18 + TypeScript + Vite + Tailwind CSS + Radix UI primitives. State management via React Query for server state and `useState` for UI state. API calls via axios.

**Consequences:**
- Vite dev server at `:5173` proxies `/api` to FastAPI at `:8000`
- Radix provides accessible dialog, sheet, checkbox primitives
- React Query handles caching, refetching, and loading states
- `paramsSerializer: { indexes: null }` on axios for FastAPI array param compatibility
- No global state store (Redux/Zustand) — React Query + local state is sufficient for current scope
- **Status note (2026-10):** Radix now provides only checkbox, dropdown-menu and popover. Dialogs use a custom portal component (`frontend/src/components/ui/dialog.tsx`); there is no sheet. Import state lives in a module-level `ImportManager` store read via `useSyncExternalStore` (ADR-018). See [frontend.md](frontend.md).

---

## ADR-009: Image serving through API, not static mounts

**Date:** 2025-01
**Status:** Accepted

**Context:** Images are stored in a hash-sharded directory. We could either mount the store directory as a static path or serve files through API endpoints.

**Decision:** Serve all images through API endpoints: `/images/{id}/file` and `/images/{id}/thumbnail`. No static file mounts.

**Consequences:**
- Frontend uses `api.getImageUrl(id)` / `api.getThumbnailUrl(id)` — never constructs filesystem paths
- Access control can be added later without changing the frontend
- Slightly more overhead per request (DB lookup + FileResponse) but negligible for a local tool
- Vite proxy handles the routing in development

---

## ADR-010: Backup strategy and database migrations

**Date:** 2026-02
**Status:** Accepted

**Context:** The application stores irreplaceable user data (image metadata, tags, image groups, CLIP embeddings) across three stores: SQLite, the hash-sharded filesystem, and LanceDB. With no backup strategy, a disk failure or an accidental `reset_database.py` run means total data loss. Additionally, the original `init_db()` function used ad-hoc hand-rolled `ALTER TABLE` statements with no version tracking, making schema evolution fragile and difficult to reason about.

**Decision:** Two separate concerns addressed together:

1. **Automated backups** (removed 2026-10-31, user decision: no scheduled backups): A `backup_database` function in `backend/pipeline/maintenance.py` creates a consistent SQLite snapshot (using the `sqlite3.backup()` API, not file copy) and a LanceDB backup. It rotates old backups: keep last 7 daily + 4 weekly. Scheduled every 24h via the Scheduler. A companion `cleanup_staging` function removes stale import staging directories (>24h old) every 6h.

2. **Alembic for schema migrations**: The hand-rolled migration code in `init_db()` is replaced with Alembic. A single initial migration (`001_initial_schema.py`) captures the complete current schema including FTS5 virtual table and triggers. `init_db()` now detects whether the database is fresh (runs all migrations), pre-Alembic (stamps at head), or already Alembic-managed (runs pending migrations). Future schema changes are added as numbered Alembic migration files.

**Consequences:**
- Backups: daily snapshots with rotation; restore procedure documented in tests (`test_backup_restore.py` proves the backup is restorable)
- Staging cleanup: disk space no longer leaks from crashed or abandoned imports
- Alembic: schema changes are versioned, reviewable, and revertable; `alembic upgrade head` is the canonical way to apply migrations
- The `alembic.ini` at project root allows CLI use: `uv run alembic upgrade head`
- Image store files are not backed up by the script — they are large, append-only blobs and the originals typically exist elsewhere; document this assumption
- LanceDB embeddings can be regenerated from images via `write_new_embeddings` if the LanceDB backup is unavailable
- **Status note (2026-10):** `cleanup_staging` no longer exists; staging is cleaned by item state (ADR-018). Scheduled tasks are now `ingest_maintenance` (hourly), `sweep_orphaned_store_files` (24h) and `reconcile_vectors` (24h); see [ingestion.md](ingestion.md#9-maintenance-and-recovery). There is no `reset_database.py`.

---

## ADR-011: Terminology rename and image_type field

**Date:** 2026-02
**Status:** Accepted

**Context:** The original codebase used "variant group" / "sub-variant" / "variants" terminology inherited from the early battlemap-only scope. As the tool broadened to handle non-battlemap images (character portraits, scene illustrations, tokens, etc.), the naming became confusing — "variant" conflated the concept of a group member with the broader "image variant" meaning. Additionally, the `BattlemapParser` name and `map_name` field were too domain-specific.

The system also needed a way to distinguish between battlemaps (which have grid metadata) and other image types like scenes (which do not).

**Decision:** Two changes made together:

1. **Terminology rename:**
   - "variant group" → "group" (or "image group"); `VariantGroup` model → `ImageGroup`
   - "sub-variant" → "subgroup"; `sub_variant` field → `subgroup`
   - "variants" (individual images in a group) → "scenes"
   - `BattlemapParser` → `ImageParser`; `battlemap_parser.py` → `image_parser.py`
   - `map_name` → `name`
   - `variant_group_name` → `group_name`
   - `/variant-groups` API route → `/groups`

   SQLAlchemy column aliases are used to map old DB column names to new Python attribute names, avoiding a database migration for the rename. For example, `Column("variant_group_name", ...).label("group_name")` or using the `key` parameter. This keeps the physical schema stable while the application code uses the new names.

2. **`image_type` field:**
   - New `image_type` column on `Image` (values: `"battlemap"`, `"scene"`; default: `"battlemap"`)
   - `ImageParser` is type-aware: scenes skip grid detection and use a reduced junk word list
   - Gallery gains a type filter in the filter panel
   - Import dialog gains a per-file type selector (override from default)
   - ImageViewer conditionally hides grid UI for scene-type images

**Consequences:**
- No database migration needed for the rename (column aliasing approach)
- All new code uses the new terminology; old DB column names are an implementation detail
- `image_type` enables type-specific behavior in both parser and UI
- Future image types (e.g., "token", "handout") can be added by extending the enum
- The column aliasing pattern means raw SQL queries against the DB still use old column names — documented for anyone inspecting the DB directly

---

## ADR-012: In-process job execution (replacing Prefect)

**Date:** 2026-02
**Status:** Accepted (supersedes ADR-003, ADR-007)

**Context:** Prefect required Docker infrastructure (Prefect server, Postgres, Redis) plus a local worker process. This was heavyweight for a single-user desktop tool: 5 containers running for what amounts to background task execution. Deployment registration, worker polling latency (~2-5s per job start), and cross-process result passing added unnecessary complexity. The observability benefits were rarely used in practice.

**Decision:** Replace Prefect with two in-process services:

1. **JobRunner** (`backend/app/services/job_runner.py`):
   - In-process `ThreadPoolExecutor` with bounded concurrency (default 2 workers)
   - Submits background functions (import processing, retagging, backfills, embedding rebuilds)
   - Tracks job status (`queued`, `running`, `completed`, `failed`), progress percentage, and result in memory
   - Supports `progress_fn` callback for real-time status updates
   - Status exposed via `/api/v1/jobs/` REST endpoints
   - `run_sync()` method for synchronous execution (used by `analyse_upload`)

2. **Scheduler** (`backend/app/services/scheduler.py`):
   - Lightweight asyncio-based periodic task runner
   - Registers maintenance functions with fixed intervals (backup every 24h, staging cleanup every 6h)
   - Runs inside the FastAPI application lifespan
   - Executes tasks via `loop.run_in_executor()` to avoid blocking the event loop

Pipeline functions in `backend/pipeline/` are now plain Python functions — no decorators, no serialization constraints. They can be called directly (CLI), submitted to JobRunner (API), or scheduled (Scheduler).

**Consequences:**
- Zero external infrastructure — no Docker, no Postgres, no Redis
- Sub-second job start latency (direct function call vs. worker polling)
- No cross-process serialization — functions share the FastAPI process's memory (CLIP model, DB engine, LanceDB connection)
- Job status is in-memory only; lost on server restart (acceptable for a desktop tool)
- Frontend Activity tray shows background job progress via polling `/api/v1/jobs/`
- CLI scripts still work directly: `uv run python -m backend.pipeline.<script>`
- The `flow_run_id` column was dropped from `ImportGroupJob` (migration 005)
- **Status note (2026-10):** The import model described here is superseded by ADR-018: imports run on a dedicated `IngestWorker`, not `JobRunner`, and `ImportGroupJob` is gone. `run_sync()` and `analyse_upload` were removed. `JobRunner` remains for maintenance jobs, backfills, model downloads and embedding rebuilds; the Scheduler's current tasks are listed under ADR-010.

---

## ADR-013: Electron for desktop deployment (over Tauri)

**Date:** 2026-02
**Status:** Accepted

**Context:** The project needs a desktop app for non-technical users. Two approaches were evaluated in detail (see archived plans `plan-electron-desktop.md` and `plan-tauri-desktop.md`):

- **Tauri v2** — Rust-based shell, smaller binary (~300-500MB), native webview. Requires Rust toolchain, more complex sidecar management, less mature ecosystem for Python sidecar bundling.
- **Electron** — Node.js-based shell, larger binary (~450-650MB due to bundled Chromium), mature ecosystem. TypeScript main process, straightforward sidecar management via `child_process`, well-established `electron-builder` for multi-platform packaging.

**Decision:** Use Electron. The main factors:

1. **No Rust requirement** — all desktop code is TypeScript, matching the frontend skill set
2. **Simpler sidecar bundling** — `extraResources` in electron-builder copies the PyInstaller output directly; no Rust-side process management needed
3. **Mature auto-updates** — `electron-updater` provides built-in GitHub Releases integration
4. **Proven ecosystem** — electron-builder handles code signing, DMG/NSIS/AppImage/DEB packaging across all platforms
5. **Binary size difference (~150MB) is acceptable** for a tool that bundles a full ML model (~600MB CLIP) regardless of shell choice

**Consequences:**
- Desktop app bundles Chromium (~150MB overhead vs native webview)
- Main process in TypeScript (`electron/src/main.ts`) handles windowing, IPC, sidecar lifecycle
- PyInstaller `--onedir` output bundled as `extraResources/sidecar/`
- Borderless window with platform-specific titlebar (hiddenInset on macOS, titleBarOverlay on Windows/Linux)
- See [electron.md](electron.md) for full architecture documentation

---

## ADR-014: Replace torch+transformers with ONNX Runtime for CLIP inference

**Date:** 2026-03
**Status:** Accepted

**Context:** The PyInstaller sidecar ships `libtorch_cpu.so` (~388 MB) and the full `transformers` package (~57 MB) — roughly 58% of the ~768 MB sidecar. The backend only uses CLIP for generating 512-d image and text embeddings. Running inference via `onnxruntime` with pre-exported ONNX graphs removes both heavy dependencies.

**Alternatives considered:**
- **FP32 ONNX** — Direct export, ~577 MB models. Larger than torch but removes torch dependency.
- **FP16 ONNX** — Half-precision quantisation, ~289 MB models. Negligible accuracy loss (max dot-product diff from torch: 0.0004).
- **INT8 ONNX** — Dynamic quantisation, ~146 MB models. Text encoder accuracy unacceptable (dot-product diff up to 0.36).

**Decision:** Ship FP16-quantised ONNX models bundled into the sidecar. Use `onnxruntime` (CPU) + `tokenizers` for inference. Keep `torch` and `transformers` as dev-only dependencies for the export script and comparison tests.

**Key changes:**
- `backend/app/services/clip_service.py` — Rewritten to use ONNX Runtime; same public interface (`CLIPService`, `get_clip_service()`)
- `scripts/models/export_model_onnx.py` — Exports optimised ONNX models + tokenizer from the torch model; quality evaluation via `--image-dir`
- `backend/pyinstaller/scene_atlas_backend.spec` — Removed torch/transformers, bundles optimised ONNX models
- Image preprocessing done with PIL + numpy (no `CLIPImageProcessor` dependency)
- Text tokenization via `tokenizers.Tokenizer` from exported `tokenizer.json`

**Quantisation test results (50 images, 13 text queries):**
| Variant | Vision Max Diff | Text Max Diff | Model Size |
|---------|----------------|---------------|------------|
| fp32    | 0.000001       | 0.000000      | 577.5 MB   |
| fp16    | 0.000384       | 0.000331      | 289.1 MB   |
| int8    | 0.039756       | 0.363677      | 145.6 MB   |

**Consequences:**
- **Update (2026-03):** The 'bundled models' consequence was superseded by ADR-017, which moved to HuggingFace-hosted model downloads.
- Sidecar drops from ~768 MB to ~350 MB (estimated, with fp16 models + onnxruntime)
- No first-run HuggingFace download (models are bundled)
- ONNX models must be re-exported when changing the base model (`scripts/models/export_model_onnx.py`)
- `backend/models/` is gitignored; CI must run the export script before building
- **Status note (2026-10):** all three models are now fine-tuned, quantised, exported and published by scene-atlas-learning's release pipeline, which also holds the quantisation research (its `docs/model-compression.md`). `export_model_onnx.py`, `publish_models_hf.py` and the torch/transformers dev dependencies were removed from this repo. The runtime still runs an int8 text encoder on CPU if a manifest declares one.

---

## ADR-015: Dedicated backend endpoint for grouped search

**Date:** 2026-03
**Status:** Accepted

**Context:** The grouped view (Hero + Mosaic cards) originally used client-side grouping: fetch flat `Image[]` from `/search`, then group locally in `useImageGrouping`. This created two critical issues:

1. **Pagination conflict:** Image-level pagination (limit: 2000) doesn't align with group-level display. Groups could be split across pages, breaking layout and breaking Edit All when total matching images exceeded 2000.

2. **Edit All truncation:** The "Edit All" feature for mass-editing multiple groups needs all matching image IDs. With image-level pagination, it silently truncated results at 2000 images regardless of actual group size.

3. **Filter spreading bug:** The original Edit All handler spread `search.filters` (an `ActiveFilter[]` array) as an object, producing integer-keyed properties and silently losing filter context.

**Decision:** Implement dedicated `/api/v1/search/groups` endpoint returning pre-grouped results:

1. **Backend**:
   - New endpoint handles browse mode (all groups, sorted alphabetically) and search mode (groups sorted by best-score, only matching image IDs).
   - Accepts `include_all_image_ids=true` to populate `all_image_ids` field with in-scope image IDs for Edit All seeding.
   - Browse mode: batch query groups with all image IDs. Search mode: leverage pre-computed RRF scoring.
   - Paginated at group level: default 25/page, max 500 groups to prevent query explosion.

2. **Frontend**:
   - New `SeedImage` type (`{ id: number; group_id: number | null }`) for Edit All seeding — only requires `id` and `group_id`.
   - `Edit All` button fetches groups with `include_all_image_ids: true`, maps response to `SeedImage[]`.
   - Uses `search.groupSearchParams` (proper `SearchParams` object) instead of broken filter spread.
   - Threshold raised to 500 groups (matches backend capacity).

3. **Type safety**:
   - `Image[]` is structurally assignable to `SeedImage[]` (backward compatible for individual view).
   - `useEditGroupLoad` marks non-seeded images as `outOfScope` in dialog (applies identically to browse, search, and individual views).

**Consequences:**
- Edit All now works reliably up to 500 groups, with no image count cap
- Active filters properly passed to grouped view (filter spreading bug fixed)
- Groups are never split across pages (pagination at group level)
- Backward compatible: `Image[]` assignable to `SeedImage[]`; `all_image_ids` field is optional
- Backend query efficiency: single batch query (browse) or zero extra queries (search mode reuses RRF scoring)
- Relevance slider filtering is client-side (instant raise) or debounced refetch (lower); pagination resets to page 0
- **Status note (2026-10):** The default page size is 50 groups (`GET /search/groups` `limit` default; `PAGE_SIZE` in `useGroupSearch`), max 500. Browse mode sorts by `created_at desc` by default. Grouping logic lives in `backend/app/services/search_service.py`.

---

## ADR-016: Multi-model embedding support via manifest files

**Date:** 2026-03
**Status:** Accepted

**Context:** We want to support multiple embedding models (OpenCLIP, SigLIP2) with different preprocessing requirements, tokenizers, and embedding dimensions. We need easy model switching for dev/testing and model-scoped LanceDB tables.

**Decision:**
- Ship a `manifest.json` alongside each model's ONNX files capturing all model-specific parameters (image size, normalization, interpolation, resize mode, tokenizer config, embedding dimension, EOS token ID)
- CLIPService reads manifest at init and configures itself — no strategy pattern or plugin registry
- Model-scoped LanceDB tables: `embeddings_{model_name}`, enabling instant switching without re-embedding
- `vector_size` is auto-derived from the manifest's `embedding_dim` at startup, before any LanceDB service is created — model identity flows through table names, not dimension matching
- sentencepiece added as production dependency (~1MB) for SigLIP2's tokenizer, with a thin wrapper that replicates HF tokenizer behaviour (including EOS token appending)
- Own export script (`export_model_onnx.py`) for full control over quantisation and manifest generation
- Manifest validation at load time catches missing/malformed fields early
- Backward-compatible fallback: if no manifest exists, hardcoded CLIP ViT-B/32 defaults are used

**Alternatives considered:**
- Strategy pattern: over-engineered for models that all follow the same ONNX inference path
- JAX for ONNX export: requires jax2tf→tf2onnx (fragile, two conversion steps)
- Pre-exported ONNX from onnx-community: less control over quantisation choices
- tokenizer.json conversion for SigLIP2: fragile, may lose text lowercasing and EOS token behaviour
- Dimension-based model compatibility checking: weak proxy — two models can share dimensions but produce incompatible embeddings; model identity is better encoded in table names

**Consequences:**
- Adding a new model requires only: export script run + manifest generation (the export now lives in scene-atlas-learning; see ADR-016's status note)
- Model switch in dev: set `SCENE_ATLAS_EMBEDDING_MODEL` env var, restart server; auto-rebuild triggers if table is missing or has wrong count
- All dev/build scripts (`setup_models.py`, `build_sidecar.py`, `export_model_onnx.py`, PyInstaller spec) respect `SCENE_ATLAS_EMBEDDING_MODEL` env var
- sentencepiece adds ~1MB to production dependency footprint
- Models directory structure: `backend/models/{model-name}/` (flat: ONNX files + manifest.json + tokenizer/)

---

## ADR-017: HuggingFace-hosted model distribution

**Date:** 2026-03-15
**Status:** Accepted

**Context:** ONNX models were previously bundled in `backend/models/` (gitignored, produced by `export_model_onnx.py`). This required developers to run the export script before the backend would start, and made it impossible for non-technical users to choose a model or download an updated version. The three models (`small`/`medium`/`large`) are now published to HuggingFace under the `jennis0` namespace as pre-built ONNX packages.

**Decision:** Ship models on HuggingFace; download on first boot or on explicit user selection.

Key choices:

1. **Download location:** `SCENE_ATLAS_DATA_DIR/models/{name}/` — user-owned, on fast storage, consistent with the split-storage spec. Dev fallback to `backend/models/{name}/` (still used by developers and CI).

2. **Completion marker:** `version.json` written *last*, after all files are verified. `is_model_downloaded()` checks only for `version.json` — any directory without it is treated as incomplete.

3. **Atomic download:** Downloads go to a temp dir (`.tmp/{name}/`), files are verified, then the temp dir is renamed to the final location in a single filesystem operation. A crash mid-download leaves no unusable partial state.

4. **Active model source:** `SCENE_ATLAS_EMBEDDING_MODEL` env var → DB `app_settings.active_model` → auto-detect (GPU present → `medium`, CPU-only → `small`). The `active_model` DB key is intentionally not seeded on first boot so auto-detect runs on fresh installs.

5. **`active_model` not in `AppSettingsPatch`:** Switching the active model triggers a multi-step background job (download, service reload, re-embed). Routing it through the generic settings PATCH would obscure that intent and risk skipping the job. A dedicated `POST /api/v1/models/active` endpoint makes the side-effects explicit.

6. **Model switch sequence:** `POST /active` submits `_download_and_activate` to JobRunner which sequences: download → `reload_clip_service()` → `wait_for_clip_ready()` → `reload_lancedb_service(f"embeddings_{name}")` → `rebuild_all_embeddings(force=True)`. `force=True` is required because the existing embeddings are for the old model and the skip-if-present guard must not fire.

7. **Model registry as single source of truth:** `backend/app/services/model_registry.py` contains all model specs (HF repos, descriptions, hardware recommendations, quantisation parameters). (The export and publish scripts that also imported it moved to scene-atlas-learning in 2026-10.)

8. **No auto-update:** `version.json` stores `hf_commit_sha` to enable future update detection, but no polling or auto-download is implemented. Intentional — compute overhead and user expectation around background downloads.

**Consequences:**
- Non-technical users can choose a model via the UI (or accept the hardware-aware default)
- CI uses `huggingface_hub.snapshot_download` to fetch pre-built ONNX — no torch/transformers needed in CI
- A fresh install with no model in `SCENE_ATLAS_DATA_DIR` starts the backend in a degraded state (CLIPService fails to load); web mode shows a blocking `ModelSetupScreen` overlay
- Stale embeddings from previous models are preserved in named LanceDB tables (`embeddings_{name}`) — user can delete via `DELETE /api/v1/models/{name}/embeddings`
- The large model is never auto-recommended; it requires explicit selection

---

## ADR-018: Durable per-item ingest pipeline

**Date:** 2026-10-15
**Status:** Implemented (PR #1; stored format added in the Phase 6 PR). Supersedes the import model in ADR-012 and the earlier import job state machine. Not yet done: perceptual "possible duplicate" flags (point 6). Current behaviour: [ingestion.md](ingestion.md).

**Context:** A reliability audit (2026-10-12) found about 50 issues in the import flow. Three structural causes account for nearly all of them.
1. **An import job was an all-or-nothing transaction.** A restart, a failed group, or dismissing a failed job deleted every image the job had imported. This existed to avoid false duplicate matches.
2. **There was no durable per-file state.** The work list lived in `JobRunner` kwargs in memory, so nothing could resume, cancel couldn't stop the worker, and maintenance timers could delete long imports part-way through.
3. **The browser drove the lifecycle.** Upload, analyse and auto-confirm ran in React effects, so tab closes, remounts and races stranded jobs in non-terminal states.

Duplicate detection was also broken under WebP conversion, and imports over ~32k files hit SQLite's variable limit.

**Decision:** Replace the import pipeline with a durable, per-item model. Full design: [ingestion.md](ingestion.md).

1. **A job contains groups, and a group contains items.** Jobs remain the user-facing unit. Every file is an `import_items` row holding its own state (`awaiting_bytes`, `ready`, `processing`, `done`, `duplicate`, `failed`, `skipped`), attempts, classified error and resulting image. Job progress is derived from item counts.
2. **Jobs have four states (`active`, `paused`, `completed`, `cancelled`) and never fail as a whole.** Cancel keeps finished work. Deleting imported images happens only through an explicit "Undo import". Dismiss only hides.
3. **A dedicated `IngestWorker`, separate from `JobRunner`,** claims items in batches, round-robin across jobs. Each batch commits in one `BEGIN IMMEDIATE` transaction with temp-then-rename file placement. LanceDB is written after commit and repaired by id-set reconciliation. Startup recovery returns in-flight items to `ready`, and an item that crashes processing 3 times is failed.
4. **Errors are classified as `file`, `transient` or `system`.** File errors fail the item. Transient errors are retried with backoff. System errors (disk full, model missing or switching, library unavailable) pause the queue with a reason instead of failing anything.
5. **Uploads send the file list first, then the bytes:** a chunked manifest, then seal (parse and group server-side), then one idempotent raw `PUT` per file. Processing overlaps the upload. Interrupted uploads can be resumed by re-picking the files.
6. **Duplicate detection has three tiers.**
   - Exact original-bytes SHA-256: auto-skip, and checked client-side before upload.
   - Canonical decoded-pixel hash: auto-skip at commit.
   - Perceptual hash: advisory "possible duplicate" only, never auto-skipped, because battlemap variants are near-duplicates by nature.

   "Import as new copy" processes the file as fully independent (own stored file, thumbnails and embedding). It is the escape hatch for a faulty match, so it shares nothing with the matched image. The shared-storage reuse path is removed.
7. **The frontend has one `ImportManager` store** outside React. It owns uploads, a hashing Web Worker and a single ETag-aware poller; dialogs and the dock are pure views.
8. **Stored-file conversion defaults to off.** The `stored_format` setting (`original`/`webp`/`jpeg`/`png`, plus quality and lossless-for-lossless-sources) converts new imports on a worker temp copy; source and pixel hashes always come from the upload.

**Alternatives considered:**
- **Patch the existing flow finding by finding.** Rejected: the stuck and destructive states are emergent from the all-or-nothing job model and client-driven lifecycle.
- **Keep running imports through `JobRunner`.** Rejected: imports would queue behind model downloads and rebuilds, and there would be no natural place for claim, recovery and system-pause logic.
- **Perceptual-hash auto-skip with a strict threshold.** Rejected: gridded/gridless and prop variants fall inside any useful threshold.
- **Hashing after conversion.** Rejected: it depends on settings and encoder, lossy output loses its link to the source, and it can't be computed client-side.
- **Leases on claimed items.** Not needed under the single-process backend; revisit if multiple backend processes are introduced.

**Consequences:**
- Restarts, crashes and network loss no longer lose or delete work.
- Every import reaches a terminal state, or a clearly displayed waiting state.
- Removed: `import_group_jobs`, `analysis_result`/`file_errors` JSON, `.file_map.json`, `confirm-all`, `/fail`, `mark_interrupted_jobs`, `expire_stale_jobs`, the per-job FTS rebuild, and six frontend import hooks.
- More HTTP requests per import (one per file). Reverse-proxy rate limits must allow for this.
- The future bulk local-library import becomes another source of bytes for the same item queue.
- Scene Atlas is unreleased, so no data migration is provided.

---

## ADR-019: Grid detector v3 (spectral comb plus trained classifiers)

**Date:** 2026-10-16
**Status:** Implemented (PR #2)

**Context:** The original detector (Canny edges plus autocorrelation, 8000 px cap) peaked at about 1.6 GB per map. It called grids on 28% of explicitly gridless maps, and made spurious hex calls. Five evaluation rounds against labels from gridded/gridless "twins" across 28 creators (see [grid-detection-v3.md](grid-detection-v3.md)) showed that a harmonic-comb detector with small trained classifiers is better. Measured by leaving one creator out at a time, v3's worst-creator F1 is .685 against .667 for the current detector, and its median is .944 against .913. It also gets the grid size exactly right more often: .945 vs .875.

**Decision:**
1. **Detector.** v3 handles maps whose longest side is 1000 px or more. It analyses at full resolution, with a harmonic comb over line-energy profiles, a per-image null distribution, spatial-coverage features and two hex measures. The decisions come from a gradient-boosted presence model and a hex logistic regression, shipped as ONNX in `backend/app/data/grid_models` and run on the CPU through the onnxruntime the app already includes.
2. **Small maps.** Maps under 1000 px keep the legacy detector, where v3 measured worse.
3. **One analysis setting.** The old tuning settings are removed. `grid_analysis_max_dim` (0 = full resolution) remains, and lowering it costs accuracy on thin-line, high-dpi maps.
4. **Grid source.** Each image records where its grid came from: `images.grid_source` is `filename`, `detector` or `user`. Re-detection never overwrites `user`, nor explicit file-name labels ("No Grid", or an exact NxM).
5. **Sibling sizes.** In size-only mode, NxM sizes from other file names in the same group are scored as candidate tile counts. They are never taken as truth.
6. **Reproducible models.** `scripts/models/grid/train_grid_models.py` rebuilds the models byte-for-byte from a features file. Images and features stay out of git because the maps are commercial artwork.

**Alternatives considered:**
- **v3 for every image size.** Rejected: it was worse on small maps in the cross-artist evaluation.
- **Hand-tuned thresholds without trained models.** Rejected: thresholds tuned on one dev sample did not hold on held-out creators (round 1).
- **Pickle or JSON models.** Rejected: pickle is unsafe and tied to the scikit-learn version, and the chosen presence model is a tree ensemble, which JSON doesn't suit.
- **Reduced-resolution analysis by default.** Rejected: 2-4x reduction blurred the 1-2 px lines on 200 dpi maps.

**Consequences:**
- Fewer false grids on gridless maps.
- More CPU on very large maps (up to about 28 s for a 761 Mpx map), with memory reserved through the ingest budget's per-format formula.
- Known limits: very dark thin-line maps, maps with only a few cells, perfectly regular one-directional patterns such as planks, and faint hex.
- The legacy detector remains only for small images.

---

## ADR-020: Auto image type on import

**Date:** 2026-10-18
**Status:** Implemented (branch `feat/auto-image-type`). Current behaviour: [ingestion.md §5.6](ingestion.md#56-auto-image-type).

**Context:** Every import asked the user to choose Battlemaps or Scenes for the whole batch. Real packs mix maps, scene art, tokens and handouts, so one choice was wrong for part of every mixed pack, and tokens and other non-map art ended up in the library. scene-atlas-learning now trains a small linear head per vision encoder (`uv run release heads`) that sorts an image into map, illustration, token or other from its embedding plus three cheap image statistics. The heads ship inside Scene Atlas, keyed by the sha256 of the encoder they were trained on (`backend/app/data/heads/image_type/<sha>.json`, `services/image_type_classifier.py`).

**Decision:**

1. **A third import type, Auto, which is the default in the import dialog.** Map → battlemap and illustration → scene. Token and other are skipped, and so is anything the head is unsure about: it falls back to "other" below its trained confidence threshold. Battlemaps and Scenes stay as fixed types and are **never classified or filtered**, because a fixed type means the user knows what the files are.
2. **Skips from Auto behave like a user's own skip, not like "not an image".** The item is `skipped` with `error_kind = "sorted_out"` and a reason (token / not a map or scene / unsure). It keeps its staged bytes and a preview, and can be **included**: `skipped → ready` (or `awaiting_bytes` if the bytes are gone), with a fixed type (whichever of map and illustration the head rated higher) so it isn't sorted again. The skip is reversible only for this kind; other skips stay final.
3. **The group editor shows what Auto skipped.** There is a count on each sidebar row and a strip above the files with previews and Include / Include all. An import with Auto skips always opens its report rather than going straight to the editor, because a folder that was skipped entirely has no gallery group to show it in.
4. **Classification happens after embedding, before grid detection.** Auto items stop prepare after decoding. The batch embeds, sorts, and finishes maps and scenes on the prepare pool: grid detection (maps only) and storing the original. Fixed-type items keep the single-pass prepare unchanged.
5. **Seal groups Auto items as battlemaps.** Group names don't depend on type. The scene parse's tags are stored too, and an item sorted as a scene commits with those tags and no grid hints from its file name, exactly as a Scenes import would.
6. **No head for the active encoder (or a mismatched embedding size) → Auto imports as battlemaps,** with a warning logged once. All three registry models have heads; Large is pinned to the revision its head was trained on.

**Alternatives considered:**

- **Import uncertain predictions instead of skipping them.** The user rejected this: a skipped map is visible and one click to include, while junk in the library is silent. The editor's count and strip are the review path.
- **Filter fixed-type imports too.** Rejected: a deliberate token or portrait pack imported as Scenes would be skipped wholesale.
- **Grid-detect every Auto item and drop the result for scenes.** Simpler, but it wastes the most expensive prepare step on every scene, token and handout, and copies skipped files into the library.
- **A new item state (`sorted_out`).** Rejected: `skipped` already means "deliberately not imported" everywhere (counts, job status, cleanup). The reversible subset is identified by `error_kind`.
- **A pre-import review step before anything is processed.** Rejected: classification needs the embedding, which needs the bytes and the worker. It would bring back the confirm step ADR-018 removed.

**Consequences:**

- Mixed packs import without choosing a type, and tokens stay out of the library unless included.
- On a 320-image real sample with the Small model (2026-10-18, raw catalog labels), about 1 in 10 maps was skipped and 6% became scenes. The review path matters, and head quality is the lever. Re-measure when heads are retrained.
- Sorted-out items are includable until the import is cleared from Activity or 24 hours after it finished, whichever is first; then bytes and preview go together (user decision 2026-10-18: a preview without its file is pointless). Finished imports leave Activity after 24 hours. Clicking Done in the report clears the import, which ends the editor review of its skips.
- Videos are sorted from their first frame (user decision: the library has video scenes as well as animated maps).
- Included images go through the queue; the open editor merges them into the group once their import finishes (`edit-group/useSortedOut.ts`).
- Found while testing: the editor could load a group that was still filling, and `PUT /groups/{id}` deleted every image the client didn't list, so editing such a group deleted the late images. Fixed on this branch: deletion is now explicit (`delete_image_ids`), and import review holds a group back until its import has finished with it (`groups_reviewable`, `reviewableGroupIds`).

---

## ADR-021: Auto-update with electron-updater

**Date:** 2026-10-19
**Status:** Implemented (PR #39). Current behaviour: [electron.md](electron.md#updates); the upgrade test: [testing.md](testing.md#upgrade-test).

**Context:** The desktop app had no update path. A release without an updater can never update itself, so it had to be in place before the first public release. Builds are unsigned (no paid signing for now), the Windows installer is NSIS, Linux ships an AppImage and a .deb, and macOS a dmg. The installer is about 275 MB, most of it the Python sidecar.

**Decision:**

1. **electron-updater with the GitHub provider**, reading `latest*.yml` from GitHub Releases. The builds keep `--publish never`; the Release workflow's publish job uploads the metadata with the installers. Blockmaps are back on, so Windows downloads differentially.
2. **Install where an install can replace itself, otherwise notify.** Windows (NSIS) and Linux AppImage download in the background and install on restart or quit. macOS (unsigned, so Squirrel.Mac would reject the update) and the .deb only say a version is out and open its release page.
3. **Stop the backend before installing.** The NSIS installer starts when install is called, before the app quits, and would find the sidecar's files in use.
4. **Automatic checks can be turned off** in Settings (the library staying on the machine is the app's pitch, and a check contacts GitHub). Check now works either way.
5. **A database snapshot before pending migrations**, because migrations only go forward (`backups/pre-migration/`, five kept; startup stops if the snapshot fails).
6. **Releases are gated on an upgrade test**: an old build installed for real is updated from a local feed, and the library and the results of a set of queries are compared before and after. Library problems always fail; changed search results fail unless the release accepts them with a reason, which goes into the release notes. A pre-publish check stops a release whose update metadata doesn't match its assets.

**Alternatives considered:**

- **Electron's built-in `autoUpdater`** (Squirrel), alone or through update.electronjs.org. Rejected: Windows needs Squirrel.Windows installers instead of NSIS, Linux isn't supported, and macOS needs signing.
- **Wait for code signing.** Rejected: the first release would have no way to update, and its users would have to reinstall by hand. The belief that unsigned updates warn in SmartScreen each time was wrong as far as we know: SmartScreen keys on the Mark-of-the-Web, which electron-updater's download doesn't get. To be confirmed on a real PC.
- **Notify-only everywhere.** Simpler, but most users are on Windows, where a 275 MB manual download and reinstall per release is what an updater is for.
- **Expected results committed as goldens** for the upgrade test. Rejected: the old version's results are the right baseline for "an update doesn't change what you see", and need no upkeep. The golden search tests already pin intended ranking changes within a version.

**Consequences:**

- Unsigned, the only integrity check on an update is the sha512 in `latest.yml`, from the same release: whoever can publish a release can update every install. Windows signing (SignPath) closes that; it then needs `publisherName` set.
- macOS auto-install needs an Apple Developer account and a `zip` mac target.
- The AppImage updater writes the new version under its own versioned name and deletes the old file, so a shortcut to the old file name stops working.
- The packaged-app tests point the updater at a closed port, so test runs never update.
- The upgrade test runs on Windows only, from a build of the same code and (since ADR-024) from the last published release. Linux is on the roadmap.

---

## ADR-022: System title bar on Linux, and desktop zoom

**Date:** 2026-10-19
**Status:** Implemented (PR #40). Current behaviour: [electron.md](electron.md#window-frame).

**Context:** On Linux the borderless window's caption buttons are drawn by Electron in GNOME's style (circles), which looks wrong on other desktops and in WSLg. Separately, the desktop app had no zoom: no visible menu, Chromium's zoom is per origin (and the origin changes with the backend's port), and Text size doesn't scale images. Under WSLg a 4K screen also reports a scale of 1, so the Linux build is tiny there.

**Decision:**

1. **Linux uses the window manager's frame**, with Electron's default menu bar removed. macOS and Windows stay borderless.
2. **Zoom is a display choice** (Settings → Appearance, 80–200%, plus Ctrl + / − / 0), applied by the preload before the first paint; the page handles the shortcuts.
3. **No default menu.** It had unsaved zoom, Reload and Toggle Developer Tools. Windows and Linux have none; macOS keeps app, Edit, Window and full screen.
4. **No device-scale setting.** Electron already follows a real Linux desktop's scale; WSLg is fixed in WSL (`GDK_SCALE`), and zoom covers anyone else.

**Alternatives considered:**

- **Draw our own caption buttons on Linux.** One look everywhere, but window state, keyboard access and double-click-to-maximise to maintain, and still not native to GNOME or KDE.
- **An "Interface scale" setting** (`--force-device-scale-factor`, applied on restart). It corrects a desktop that reports the wrong scale, not an accessibility need; zoom applies at once and is what WCAG's resize-to-200% expects.

**Consequences:**

- The Linux window looks like every other app on that desktop, not like the Windows and macOS builds.
- F11 (full screen) and Ctrl+W no longer work on Windows and Linux, as they came from the default menu.
- The room left for the window's own controls is sized in window pixels from the zoom, so zoom and Text size don't push header controls under the Windows caption buttons or the macOS traffic lights.
- The main window now remembers its size, position and maximised state (also requested 2026-10-19).
- Zoom at 200% puts most windows into the compact layout, so the layout reflows rather than scrolling sideways.

## ADR-023: Server-mode update check

**Date:** 2026-10-19
**Status:** Implemented (branch `feature/release-process`). Current behaviour: [backend.md](backend.md#update-check), [frontend.md](frontend.md#updates).

**Context:** ADR-021 gave the desktop app an updater, but a self-hosted server (Docker or standalone) said nothing about new releases, and Settings didn't even show its version. A server can't update itself: its admin pulls and rebuilds. Server mode has no authentication or roles, so anything Settings shows, every user behind the proxy sees, and any endpoint every user can call.

**Decision:**

1. **The backend checks, not the browser,** in server mode only: GitHub's `releases/latest` API, 60 s after startup and then every 24 h, in an asyncio task that never blocks startup. The desktop sidecar never checks; Electron does.
2. **`SCENE_ATLAS_CHECK_FOR_UPDATES` (default on) turns it off,** and then no outbound request is made at all. It is an environment setting for the admin, not a UI toggle, because there are no roles to keep users from changing it.
3. **The API only returns the cached answer** (`GET /system/updates`). There is no Check now: unauthenticated users could spend the server's 60-requests-an-hour GitHub limit.
4. **Failures are quiet and keep the last good answer.** 404 (no release yet) counts as up to date; timeouts, offline hosts, rate limiting and malformed responses log one warning per streak.
5. **Versions are compared by their release numbers,** and a stable release beats a prerelease of the same numbers. Prereleases are never offered. A running version that isn't a plain release (a dev build) is reported as `unknown` and never nags.
6. **One Settings section for both modes,** fed by Electron or the backend. Server mode is read-only: the version, the status, and links to the release notes and the upgrade guide. No toast on a server: most people behind its proxy can't upgrade it, so a toast would only be noise for them.
7. **Stdlib `http.client` to a fixed host and path, no new dependency,** and a small comparator rather than `packaging`: neither an HTTP client nor `packaging` is a declared runtime dependency (both arrive only through `huggingface-hub`).

**Alternatives considered:**

- **Check from the browser.** Rejected: every user and every page load would call GitHub, from users' IPs, and it would bypass the admin's off switch.
- **Run it on the maintenance Scheduler.** Rejected: that is gated by the `scheduler_enabled` runtime setting and persists last-run times, so after a restart the cached answer would be empty for up to a day.
- **Persist the last answer to disk.** Not needed: restarts are rare on a server, and the first check after one is a minute away.
- **The releases Atom feed** (what electron-updater reads, with no rate limit). Rejected for now: it lists prereleases, so finding the latest stable means parsing XML entries; once a day the API limit is no concern.

**Consequences:**

- Every server with the default setting contacts `api.github.com` daily, revealing its IP address and running version (in the `User-Agent`). Documented in [configuration.md](../docs/deploy/configuration.md#updates).
- A private repository looks the same as one with no releases (404), so checks report up to date until the repository is public.
- The upgrade link points at the Docker guide (`deploy/server#updating`); standalone installs upgrade differently ([standalone.md](../docs/deploy/standalone.md#updating)).
- The comparator handles only `x.y.z` releases; a release tag in another form makes every check fail (logged once).

## ADR-024: Versions in the repo, draft releases and a published Docker image

**Date:** 2026-10-19
**Status:** Implemented (branch `feature/release-process`). How to release: [releasing.md](releasing.md).

**Context:** The Release workflow took the version as an input and wrote it into `package.json` on the build runners only. The repo stayed at 0.1.0, so the backend (`pyproject.toml`, `backend/__init__.py`, `settings.app_version`) reported 0.1.0 in every release, as did every Docker and source install: no server could tell which release it ran, so no update check could work. Releasing meant a dry run, then a second run with `publish=true` that rebuilt everything, so the artifacts checked were never the ones shipped, and the release went live at once. Nothing stopped a publish from a branch, a version already released or older than the last, or a prerelease being marked latest and offered to every install. Server installs built the image from a clone and updated with `git pull` on `main`, i.e. onto unreleased code.

**Decision:**

1. **The version lives in the repo** and changes in a PR: `package.json` (with its lockfile) for the desktop app and `backend/__init__.py` for the backend, which `pyproject.toml` reads (hatch dynamic version) and `config.py` imports. `scripts/release/release_version.py bump` sets both; a unit test fails if they disagree. The frontend's unused version is gone.
2. **A preflight job** checks the version first: publishing only from `main`, a plain semver, newer than every `v*` tag.
3. **One run makes a draft release** from its own builds; a person checks it and publishes it on GitHub. Drafts are invisible to electron-updater and to the Docker `latest` tag. Hyphenated versions are GitHub prereleases.
4. **A CPU Docker image on GHCR**, pushed as `sha-<commit>` by the run and tagged with the version and `latest` only when the draft is published (`release-published.yml`). The container user moves from a build argument to Compose's run-time `user:`, so one image serves every host.

**Alternatives considered:**

- **Version from the git tag** (hatch-vcs or stamping at build time). Rejected: Docker builds, PyInstaller and source installs without `.git` would each need plumbing to learn their version, and a bump PR is a small price for a version visible in the code.
- **The workflow commits the bump to `main`.** Rejected: it needs a token that bypasses branch protection, and every change to `main` goes through a PR.
- **Start as root and drop privileges in an entrypoint** (the PUID/PGID pattern) for the runtime user. Rejected for now: it can fix a volume's ownership when the UID changes, but runs as root at start and adds a script; Compose's `user:` with a world-writable volume root does the job without root.
- **Push `<version>` and `latest` from the run.** Rejected: a draft that is later discarded would already be what `docker compose pull` fetches.

**Consequences:**

- A release takes a bump PR, then the workflow, then a click to publish.
- `main` between releases reports the last release's version.
- Server installs without a clone: the release carries `docker-compose.yml` and `env.example`. The GPU profile still builds from a checkout of a release tag.
- The GHCR package must be made public once, by hand, after the first push.
- Changing `SCENE_ATLAS_UID` after the first start needs a `chown -R` of the data volume.

## ADR-025: The user chooses how the desktop app updates

**Date:** 2026-10-20
**Status:** Implemented (branch `feature/update-choice`). Current behaviour: [electron.md](electron.md#updates).

**Context:** ADR-021's only control was "Check for updates automatically". On Windows and the AppImage, a check that found a version downloaded it at once and installed it on quit, Check now included, so the choice was between not hearing about updates and having them installed. The first check also ran 15 s after first launch, before the user could reach Settings. The user asked that updating be easy to refuse: never forced.

**Decision:**

1. **Three choices**, in Settings → Updates and on the setup wizard's first step: Automatic (as before), Ask first (say a version is out; download and install only when the user presses Update) and Off (Check now only, then as Ask first). Saved as `updateChoice` in the app config.
2. **Ask first is the default.** Nothing installs without a click.
3. **No checks until a choice is made.** The wizard shows the choice before the app first contacts GitHub; finishing setup records the default if the user left it. Libraries set up before this get the default the next time the app opens past setup.
4. **An update the user asked for installs on quit,** as Automatic's do: pressing Update is the decision, so Restart to update or quitting both install it. Moving away from Automatic after a download keeps Restart to update on offer but stops the install on quit.
5. **Notify-only installs (macOS, .deb) have no Automatic.**

**Alternatives considered:**

- **Keep two states, but make Off never install.** Simpler, but no way to hear about a fix without either installing it automatically or checking by hand.
- **Skip this version.** Not now: Ask first already never installs, and a skipped version would need its own state and UI.
- **Default to Automatic.** More users on the latest version, but they'd have to find Settings to stop it; the user wants nothing installed without a click.

**Consequences:**

- Fewer users on the latest version, so fixes reach people more slowly and old versions linger. Release notes matter more.
- The upgrade test presses Update when a build waits for it; 0.1.x builds (Automatic-only) download by themselves.
- A 0.1.x config's default-on checks become Ask first, and an explicit off stays Off.

---

## ADR-026: Library setup in the wizard, and the linked library

**Date:** 2026-10-19
**Status:** Accepted (built, PR #51). Design: [library-setup.md](library-setup.md).

**Context:** Most new desktop users already have a maps folder, often a large one (the target library is 56k images, 216 GB). Today they have two options, and both are wrong for them. The Electron storage window asks for two folders before the app exists and warns them off their maps folder. Local folder import then copies everything, which doubles the disk use. Storage is also chosen in a separate window from the rest of setup. The library has no identity, so a folder from an earlier install can't be recognised.

**Decision:**

1. **Storage is chosen in the setup wizard.** It's a desktop-only "Your library" step after Appearance. The storage window is removed.
   - The app first starts on provisional default folders.
   - Changing them restarts the backend in the same window, before any step that saves to the library.
2. **A library has three places:**
   - app data: database, index, thumbnails, models; always local;
   - a store: originals of copied imports, backups, a marker;
   - an optional, **read-only** linked folder.
3. **One linked folder.** Files are referenced as `(source_id, rel_key)` and indexed in `source_files`, so rescans don't re-hash files they've seen.
   - Scans run at startup, on a timer (a setting, default 15 minutes), when the desktop window regains focus, and on demand. There's no file watching: a scan with no changes only lists the folder.
   - Moves are matched by content hash. Missing files keep their images.
   - Removing an image never touches the file.
   - On the desktop, the store defaults to `<linked folder>/Scene Atlas`.
   - Store files keep their hash-shard names.
4. **Library identity.** A `library_id` lives in the database, mirrored by `scene-atlas-library.json` markers in app data and the store, with hints to the other folders.
   - The startup check refuses folders that belong to different libraries, or a store without its database.
   - Pointing the wizard at a library reopens it.
5. **Server mode gets the linked folder through `SCENE_ATLAS_LINKED_LIBRARY_DIR`.** It comes from configuration, never from a client-named path. That's why it's acceptable on a server, where local folder import isn't.
6. **All original-file access goes through one source interface** (list, stat, local path, plus put and delete for the store only). Linked reads are checked to stay inside the root. This also keeps S3-compatible stores open for later.

**Alternatives considered:**

- **Copy an existing folder in with local folder import.** Rejected: it doubles disk use, and the user's folder stops being the source.
- **Readable `Author/Pack/file` paths in the store.** Rejected: renames, author changes and regrouping would each mean moving files and keeping disk and database in step.
- **One import job per subfolder for the first scan.** Rejected: jobs are scheduled round-robin, so every folder would finish at about the same time, near the end. Fifty dock rows would also be noise. One job claimed in group order finishes packs in turn.
- **Hand wizard choices through the relaunch.** Rejected: this is the `pendingStoredFormat` handoff removed in the first-run rework. Ordering the steps avoids it.
- **Restore from backups when the database is missing.** Deferred: backups will be designed as their own feature.
- **Several linked folders.** Deferred: the data model allows it, but setup and Settings offer one.

**Consequences:**

- Large existing libraries can be used without copying. The first scan takes hours. Since ADR-028 the gallery shows its images only once the scan is grouped, at the end; the empty-library screen shows its progress meanwhile (2026-11-06).
- `images.storage_key` becomes nullable. Two deletion paths that mishandled a NULL key are fixed.
- A library is recognised wherever its folders are. Moving it by hand works if the app is pointed at the new location; a proper Move library is still due before launch.
- Without backups, losing app data still loses a library's metadata. Linked files can be rescanned, but stored files have generated names.

## ADR-027: "Linked library", and SCENE_ATLAS_ environment variables

**Date:** 2026-10-21
**Status:** Accepted

**Context:** The linked folder had four names: "Use a folder of images you already have" in setup, "Images folder" in Settings, "Your own folder" in the docs, and `LINKED_LIBRARY_DIR` in configuration. Environment variables had no prefix (`DEBUG`, `PORT`, `CORS_ORIGINS`), and Docker used `IMAGE_DIR` for the same folder standalone servers called `IMAGE_LIBRARY_DIR`. There are no users yet, so nothing needs to stay compatible.

**Decision:**

1. **"Linked library" is the user-facing name**, and leaving it is **Unlink**. It's an independent library that Scene Atlas links to, not a folder Scene Atlas owns. Setup offers "Link a library you already have".
2. **Every environment variable starts with `SCENE_ATLAS_`.** Settings uses pydantic-settings' `env_prefix`; the few direct reads (`SCENE_ATLAS_EMBEDDING_MODEL`, `SCENE_ATLAS_CONVERT_TO_WEBP`) and Compose-only variables (`SCENE_ATLAS_PORT`, `SCENE_ATLAS_UID`, `SCENE_ATLAS_GID`) follow it.
3. **The storage roots are named after their UI folders:** `SCENE_ATLAS_DATA_DIR` (Search data), `SCENE_ATLAS_IMAGES_DIR` (Imported images) and `SCENE_ATLAS_LINKED_LIBRARY_DIR`. The `Settings` fields were renamed to `data_dir` and `images_dir` to match, so every variable is exactly `SCENE_ATLAS_` plus a field name, with no aliases (an alias plus `populate_by_name` also accepted `SCENE_ATLAS_IMAGE_LIBRARY_DIR`).
4. **Docker uses the same name as the app.** `.env`'s `SCENE_ATLAS_IMAGES_DIR` is the host folder; Compose mounts it at `/app/images` and sets the container's own value. `.env` isn't copied into the image, so the two never meet.

**Alternatives considered:**

- **"Linked folder" or "Watched folder".** Rejected: "folder" undersells a collection the user maintains themselves, and a watched folder in other apps usually means files are copied in.
- **An `SA_` prefix.** Rejected: too short to be unambiguous, and `SCENE_ATLAS_VERSION` already used the long form.
- **Accept the old names with a deprecation warning.** Rejected: no users yet.

**Consequences:**

- Every `.env`, systemd unit and compose override written before this must be renamed.
- `SCENE_ATLAS_APP_MODE` keeps the field name after the prefix, so it reads a little redundantly.

---

## ADR-028: Variant grouping by bottom-up tree walk, once an import has finished

**Date:** 2026-10-22
**Status:** Proposed

**Context:** `group_files` groups maps from paths alone and fails structurally. It reads the second folder as the group whatever it is, chains sorted file-name prefixes until whole makers collapse, and has no content evidence. Research in scene-atlas-learning (experiments E0–E5, `docs/variant-grouping-results.md`) built a benchmark of real libraries rearranged into realistic layouts, and found a bottom-up tree walk that scores BCubed F1 0.976 there (`group_files` 0.67) and 0.944 on makers it was never tuned on. Its best evidence (pHash renditions, layout agreement, embedding cohesion) only exists after the ingest worker has processed an image, but groups used to be planned at seal time.

**Decision:**

1. **Maps are grouped by the tree walk** (design/variant-grouping.md), with content, by detected type. **Scenes** are grouped after the maps, never changing them (research E7, design §2.2): they join a map group as its renditions, by their own folder, or by name among neighbours, and otherwise start alone and join only on positive evidence (`group_files` no longer groups scenes). Other images join their folder's map group when that folder holds one map group only; the rest keep `group_files`. The walk is **scale-invariant** (research E6, design §2.1): a folder is grouped the same imported alone or inside a large import, so its rules ask what a folder is, never how much it holds; size only adds naming-convention evidence.
2. **Groups are minted once, when an import has finished, and the pipeline never changes them afterwards** (user decision, 2026-10-22). While importing, images are committed without a group and listed nowhere (`images.awaiting_grouping`); progress is per file. A job with nothing open is `grouping` until a grouping phase identifies its groups over all its files and mints them in one write transaction; then it is `completed`.
3. **Late files** (retry, include, import as copy) re-open the job and are grouped when it finishes again: only their new images are placed, into the group their file was in or a group of the job their group overlaps, else a new one. Nothing already grouped moves.
4. **Grouping features are stored per image**: a 256-bit pHash identical to the research catalog's, and a 32×32 edge-map layout descriptor; pixel sizes come from the image row. Embedding thresholds ship per encoder (`data/heads/grouping/<sha>.json`); without one, embedding rules are off.
5. **Suggestions** (joins the walk deliberately withholds, with reasons) are computed but not yet stored or shown.

**Alternatives considered:**

- **Two passes: a paths-only walk at seal, then content refinement merging the seal's groups (per top-level folder as each finished, and once at the end).** Built, then rejected: the complexity of changing groups after they are presented (merge-only planning, edit provenance, refinement stamps and review gating, partitions).
- **Group at seal from paths only** (as before). Rejected: twin folders (gridded and gridless copies under different names) can only be joined by content.
- **Reuse the 64-bit pHash.** Rejected: the research thresholds are calibrated on the 256-bit hash, and the 64-bit hash is a different algorithm (cv2 DCT, DC included).
- **A learned pair model (research E4, `gbdt_pool`).** Deferred: it ties the tree walk on clean libraries and is less explainable. The walk records a reason for every join.

**Consequences:**

- A new table and two new columns (`import_jobs.grouped_at`, `images.awaiting_grouping`), migration 029, and a job status `grouping`.
- An import's images appear in the gallery all at once, when it is grouped, not as they land; none of its groups can be reviewed before then. The gallery refreshes when a job's `grouped_at` changes.
- Every listing or count of images excludes those awaiting a group (`models.listed_images()`).
- Libraries imported before this keep their groups; an import still running at the upgrade finishes into the groups its seal planned.

## ADR-029: Compact the vector table as it grows; ingest stays prepare → embed → commit

**Date:** 2026-11-04
**Status:** Accepted

**Context:** Profiling a 10k–20k first import (`stress_tests/ingest_scale.py`) found that nothing ever compacted the LanceDB vector table. Each batch's `merge_insert` added a fragment and a version, so writes slowed with the table (13 ms per batch at 2k rows, 100 ms at 20k) and so did searches (156 ms at 16k rows, against 35 ms compacted). Lance's `optimize()` rewrites every fragment under ~1M rows, the previous compaction's output included, and by default it keeps every superseded copy for 7 days (41 → 235 MB over four compactions at 20k rows).

**Decision:**

1. **Compaction is decided from the table itself.** `LanceDBService.compact_if_fragmented()` compacts once the fragment count reaches `max(64, rows // 2048)`. Because each compaction costs the whole table, the interval grows with it, keeping the rewriting to a few percent of total ingest time.
   - Superseded files are removed after 60 s (`CLEANUP_AFTER`), long enough for a search already running on an older version.
   - Only background writers call it: the ingest worker after a vector write, and vector reconciliation.
   - After a failure it waits 10 minutes before trying again.
   - The details are in storage.md, LanceDB Vector Store, Compaction.
2. **Pipelining was tried and dropped.** The worker claimed batch k+1 and prepared it on the pool while batch k embedded and committed.
   - On 4 CPU cores it gained nothing alone: ONNX Runtime's spinning threads took the cores the prepare threads needed. With spinning turned off for the image encoder, it gained +8% (3k A/B).
   - It cost a second in-flight batch with its own claim and release states: a new item event, releasing the batch claimed ahead on pause, hold, stop and system pause, attempts charged to two batches on a crash, and stop and hold waiting on the extra batch.
   - That isn't worth +8%. It may pay where embedding runs on a GPU (not measured).

**Consequences:**

- Vector writes and searches no longer degrade with fragment count (searches still grow linearly with rows), and the vector directory stays near the table's own size.
- A compaction holds the vector write lock for ~13 µs a row (0.3 s at 20k rows, ~2.6 s at 200k). A single-image delete from the gallery (`deletion_service.py`, which deletes the vector after `db.flush()` while holding the SQLite write lock) can wait that long behind one.
- The batch loop is unchanged. The bigger ingest win of this round was in grid detection (`annulus_medians`, about +11–14%).

## ADR-030: Files without an image take no part in grouping

**Date:** 2026-11-04
**Status:** Accepted

**Context:** The grouping phase (ADR-028) walked every file the seal parsed. Files that made no image (sorted out by Auto, failed, duplicates) went into the map walk by path, without content. A property test over the walk's scenarios showed they changed the groups: a token beside a map's files became a map group of its own, so the map's scene no longer attached and the map split; creators, subgroups and existing-group matching changed elsewhere. Their type is the classifier's guess, and Auto only skips what it doubts. Separately, a skipped file must stay findable: the classifier can be wrong, and the editor showed skipped files only per gallery group.

**Decision:**

1. **Grouping is type-aware and sees only images.** Maps go through the walk and scenes through `group_scenes` as before; files that made no image take no part (user, 2026-11-03).
2. **They are placed afterwards**, never changing a group: with the map group their folder or name points to (the scene attach step, r2 and r3), so the editor shows them with that map.
3. **The rest go to the job's one ungrouped import group** (`import_groups.ungrouped`, migration 033), never a gallery group. The import review lists its skipped images as **Skipped by Auto**, and the report as **Not in a group**. Nothing is dropped from view (user, 2026-11-03).
4. A file in the ungrouped group that makes an image (Include, Retry) is grouped like any other image; the group is deleted once empty.
5. Naming is unchanged: the learned namer names map groups, the parser names scene groups, until there is a scene namer (user, 2026-11-03).

**Alternatives considered:**

- **Group every file by type, skipped ones included** (as before). Rejected: their names and folders change the groups, as measured.
- **Group without regard to type** (maps and scenes in one walk). Rejected (user): maps and scenes need different decisions; scenes are rarely in groups, and a map and a scene of one place share no content.
- **Leave unplaced skipped files only in the report's Skipped list.** Rejected (user): an item only in the report is effectively invisible, so a misclassification would go unnoticed.
- **A gallery group per unplaced file, or one for all of them.** Rejected: such a group has no images, and outlives the 24 hours the skipped files and previews are kept.

**Consequences:**

- Migration 033 adds `import_groups.ungrouped`. `group_count` and the report's group count leave the ungrouped group out; it is listed last.
- `GET /imports/sorted-out` also takes `job_id` (an import's skipped images in no group); job summaries carry `ungrouped_sorted_out`.
- A failed file alone in its folder no longer gets an import group named after it; it is in the ungrouped group (the report's Failed list is unchanged).

## ADR-031: A fresh Search data folder from Settings: Move, Rebuild or New library

**Date:** 2026-11-29
**Status:** Accepted

**Context:** In Settings, changing Search data to an empty folder while keeping Imported images was refused (`app_data_not_here`: the images folder's marker names a library whose database isn't there), and the only way on was Cancel. Users want a new index in a fresh folder: the folder settings look independent, but the database and the image store are one library. The store is hash-named (`a1/b2/a1b2….jpg`), so names, groups, tags and types exist only in the database: an index can't be rebuilt from the images folder alone. Models also live in Search data (`<data>/models`), so any fresh folder would download them again.

**Decision:** When only Search data changed and the check returns `app_data_not_here`, the pending box offers three actions beside Cancel (user, 2026-11-29):

1. **Move here**: the existing Move (§10 of export-backup-move.md), to the folder already chosen.
2. **Rebuild here**: a job (`POST /library/search-data/prepare`, `reindex: true`) copies the models and exports this library's metadata to `<folder>/rebuild/staged.jsonl`; Settings then restarts onto the folder, where `build_in_place` builds it at startup, keeping the store's library id. Vectors and thumbnails are made again after startup. The old Search data folder is left as it was.
3. **New library…**: picks a new Imported images folder; then **Create library** copies the models (`reindex: false`, which also removes a stale staged export) and restarts. A new library never shares the old images folder: a purge or set-aside in one would delete the other's files.

`/library/inspect` returns the refusal's code (`refusal`), so the UI chooses actions by code, not by message. `build_in_place` now keeps the export's `active_model`, as there's no install to keep one from.

**Alternatives considered:**

- **Rebuild the index from the images folder.** Rejected: hash-named files carry no metadata; the result would be thousands of unnamed, ungrouped images.
- **New library on the old images folder.** Rejected: two libraries owning one store, each able to delete the other's files.
- **Offer the actions in the first-run wizard.** Not needed: nothing is open to move or rebuild from. Lost Search data with surviving images is already handled by the loading page's **Rebuild from export…** (§8.5).

**Consequences:**

- Rebuild here refuses while an import has images awaiting grouping (they aren't exported, so the startup set-aside would move their files out of the store), and while a purge, move, rebuild, export or re-embed runs. Purge, Move and rebuild refuse while it runs.
- Rebuild here re-embeds the whole library after the restart (hours on a large one); the copy says so.
