# Search Architecture

## Overview

Scene Atlas uses **hybrid search**: CLIP similarity, normalised per query, ranks the images, and FTS5 keyword matches on an image's name and tags add bounded bonuses (see [Ranking](#ranking)). The frontend sends a single query string; the backend ranks candidates, applies SQL filters, and returns results a page of groups at a time.

## Search Modes

Users control which search paths run via a prefix on the query string:

| Prefix | Mode | What runs | Use case |
|--------|------|-----------|----------|
| _(none)_ | Hybrid | CLIP + keyword bonuses | Default — best for most queries |
| `~` | Semantic-only | CLIP only | Visual similarity ("a dark cave with water") |
| `=` | Text-only | FTS5 only (all words first, then any word) | Exact keyword matching, faster |

`useGallerySearch.ts` strips the prefix before sending `query`, `semantic_only`, and `text_only` params to the API.

## Data Flow

```
User types query in search bar
    │
    ▼
Frontend (useGallerySearch.ts)
    ├── Strip prefix (~, =)
    ├── Build SearchParams
    └── GET /api/v1/search/groups (or /search/)
            │
            ▼
    api/search.py — parses params into SearchFilters + SearchMode
            │
            ▼
    services/search_service.py
    ├── image_conditions() / group_conditions()
    │   └── SQL WHERE clauses from filters
    │       (image_type, media_type, gridded, authors,
    │        tags, exclude_tags, colors, etc.)
    │
    ├── rank_candidates()
    │   ├── [text_only] fts_search(query)  ← all words, then any word
    │   ├── clip_service.encode_text(query)
    │   │   └── lancedb_service.search_similar(embedding)
    │   │       ← id-only; restricted to the filtered images when
    │   │         filters leave ≤ 5,000 (prefilter)
    │   ├── normalise similarity between top and floor
    │   └── [hybrid] phrase_matches() + word_matches() bonuses
    │
    ├── Filter candidates in SQL as (id, group, sort key) rows
    ├── Rank groups by their best image, take a page of groups
    ├── Sort the page (by relevance, name, or created_at)
    └── _load_images(page ids)  ← tags/colours/group in a fixed
                                   number of queries
            │
            ▼
    Frontend receives images[] + scores{}
    └── Client-side relevance slider filters on the scores
```

## FTS5 Text Search

### Virtual Table

```sql
CREATE VIRTUAL TABLE image_fts USING fts5(
    name, filename, author, search_text,
    content='images', content_rowid='id',
    tokenize='porter unicode61 remove_diacritics 2'
);
```

**Tokenizer chain:**
- `porter` — Stemmer: "forests" matches "forest", "mining" matches "mine"
- `unicode61` — Case-folding and Unicode normalisation
- `remove_diacritics 2` — "Cepeku" matches "Čepeku"

### Column Weights (BM25)

| Column | Weight | Rationale |
|--------|--------|-----------|
| `name` | 10.0 | Title matches are highest priority |
| `search_text` | 5.0 | Tag values and metadata |
| `filename` | 1.0 | Useful fallback |
| `author` | 0.5 | Rarely matches user intent |

BM25 scores are **negative** — more negative = better match.

### Query Processing

`_sanitize_fts_query(raw)` sanitizes user input:
1. Strips FTS5 boolean operators (`AND`, `OR`, `NOT`)
2. Extracts balanced `"quoted phrases"` and sanitizes their interiors
3. Strips all remaining non-word/non-space characters from loose text
4. Single-word phrases degrade to plain terms; unbalanced quotes become loose words

### Text-Only Queries

`fts_search()` (keyword-only search, and hybrid search's fallback when semantic
search is unavailable) runs two passes for queries of 2+ tokens:
1. **AND pass** — all terms/phrases must match (implicit in FTS5 space-separated syntax)
2. **OR pass** — any term/phrase matches, appended after the AND results

A text-only result scores `1 + 1 / (1 + rank)` in that order: above the
relevance slider's range, so a hybrid search that falls back to keywords
never has results hidden by it. Hybrid search's
keyword bonuses don't use `fts_search`, and have no OR pass.

Quoted phrases use FTS5's native phrase matching:
- `"forest shrine"` — matches only when "forest" is immediately followed by "shrine"
- `"forest shrine" cave` — phrase AND + regular term AND

### Search Text Construction

`build_search_text()` in `image_parser.py` builds the indexed text at ingest time:
- CamelCase splitting: `"desertCanyon"` → `"desert Canyon"`
- Separator replacement: underscores, hyphens, dollar signs → spaces
- Components: image name + filename + author + tag values + subgroup paths

## CLIP Semantic Search

### Model Selection

Three models are offered, each hosted on HuggingFace and downloaded on demand to `SCENE_ATLAS_DATA_DIR/models/{name}/`. The active model is resolved in priority order:
1. `SCENE_ATLAS_EMBEDDING_MODEL` env var (dev/operator override)
2. `active_model` key in `app_settings` DB (set via `POST /api/v1/models/active`)
3. Auto-detect: GPU present → `medium`, CPU-only → `small`

| Name | Architecture | Embedding Dim | HF Repo | Notes |
|------|-------------|---------------|---------|-------|
| `small` | CLIP ViT-B/32 (laion2B), vision fp16, text int8 | 512 | jennis0/scene-atlas-small | Default without GPU |
| `medium` | SigLIP2-base-patch16-384 fine-tune, w4a16 | 768 | jennis0/scene-atlas-medium | Default with GPU |
| `large` | SigLIP2-large-patch16-384 fine-tune, w8a16 | 1024 | jennis0/scene-atlas-large | GPU strongly recommended |

`clip_service._default_models_dir()` uses `SCENE_ATLAS_DATA_DIR/models/{name}/` when it contains a `manifest.json`. Otherwise, in a non-frozen (dev) run it falls back to `backend/models/{name}/`, so developers can test locally exported models without a HF download. Frozen builds never use the dev fallback.

Each model directory (whether in SCENE_ATLAS_DATA_DIR or backend/models/) contains:
- `manifest.json` — model parameters (embedding dim, image size, normalization, tokenizer config)
- `clip_vision_encoder.onnx` and `clip_text_encoder.onnx`
- `tokenizer/` subdirectory
- `version.json` — HF commit SHA + download timestamp (completion marker, SCENE_ATLAS_DATA_DIR only)

### Model Configuration Flow

At startup (`main.py`), `vector_size` is set from `manifest.embedding_dim`. The LanceDB table is scoped to the model: `get_collection_name(model)` → `embeddings_{model_name}` (e.g. `embeddings_small`), used by `get_lancedb_service()` and `reload_lancedb_service()`.

Switching models creates a new LanceDB table — the old table is preserved (not deleted). Run `rebuild_all_embeddings(force=True)` after switching to populate the new table. The `POST /api/v1/models/active` endpoint handles the full switch sequence automatically.

### Inference

ONNX Runtime with automatic provider selection: CUDA → DirectML → CoreML → CPU (configurable via `SCENE_ATLAS_INFERENCE_DEVICE` env var; see `ort_providers.py`). The model loads on a background thread at startup (`start_clip_background_load()`); `get_clip_service()` blocks until it is ready, and `get_clip_unavailable_reason()` reports a missing or failed model without blocking.

### Vector Database

LanceDB runs **in-process** (disk-backed, memory-mapped, no Docker). Thread-safe: writes serialised via `RLock`, reads lock-free.

- **Table:** `embeddings_{SCENE_ATLAS_EMBEDDING_MODEL}` (model-scoped)
- **Distance metric:** Cosine distance (service converts to similarity by subtracting from 1.0)
- **Score threshold:** model-dependent (configured per model in the model registry via `get_semantic_threshold()`)
- **Candidates:** one id-only search of up to 10,000 images, kept up to 1,500 groups (see [Ranking](#ranking)). There is no ANN index: a search is an exact scan (~150 ms at 43k images), and a prefiltered one scans only the filtered rows.

### Query Flow

1. `clip_service.encode_text(query)` → N-dim normalised vector (depends on active model; see model table above)
2. `lancedb_service.search_similar(embedding, limit, image_ids)` → `[{image_id, score}]`, best first (the model's threshold is applied in `rank_candidates`, after the floor)

### Vector Population & Maintenance

LanceDB is the **semantic search index, not the source of truth** — SQLite is authoritative. If LanceDB loses data, embeddings can be regenerated from images.

**Population during ingestion** (`backend/pipeline/ingest_process.py`, see [ingestion.md](ingestion.md)):
1. `embed()` — `embedding_generation.batch_generate_clip_embeddings()` encodes a batch in one call
2. Images are committed to SQLite first, then `write_vectors()` calls `lancedb_service.batch_add_embeddings()`
3. Each row stores `image_id`, `filename`, `author`, `base_name`
4. A failed vector write is logged and left for reconciliation; the images stay committed

**Deletion** (`backend/app/services/deletion_service.py`):
- Single image: `lancedb_service.delete_image_embedding(image_id)`
- Batch (group/bulk deletes): `lancedb_service.delete_embeddings(image_ids)` in chunks
- Cascade deletion removes the LanceDB row alongside SQLite row and filesystem files

**Reconciliation** (`backend/pipeline/vector_reconcile.py`, `reconcile_vectors()`):
- Compares the SQLite image id set with the LanceDB id set (ids, not counts)
- Re-embeds images missing a vector from their stored thumbnails; images without a thumbnail are counted as `unrepairable`
- Deletes vectors whose image no longer exists
- Runs once at startup after the model is ready (via the job runner) and every 24 h via the scheduler

**Full rebuild** (`backend/pipeline/write_new_embeddings.py`):
- `rebuild_all_embeddings()` — clears the active model's table, then runs `reconcile_vectors`, which re-embeds every image from its medium thumbnail (what imports embed) and writes batch by batch. A rebuild that stops part-way is finished by the next startup reconciliation.
- Reports per-image progress ("320 of 4,761 images"); stops with `VectorWriteError` if LanceDB refuses `MAX_FAILED_WRITES` (3) batches in a row, rather than reporting progress while saving nothing.
- Without `force`, skipped when every image already has a vector
- Used after model changes (`POST /api/v1/models/active` runs it)
- Until October 2026 it re-encoded the original files and wrote 100-row batches; a model switch on a 4,761-image library saved nothing (every LanceDB merge failed with "Spill has sent an error") while showing 50%.

**Backup:**

## Ranking

`rank_candidates()` scores each candidate image; constants are at the top of
`search_service.py`. Everything is counted in **groups**: an image's variant
group, or the image alone if it has none (ungrouped duplicates are left for the
user to see and group, not merged by pHash).

1. **Candidates.** One vector search returns up to 10,000 images (ids and
   similarity only). They are walked best first and kept up to the first image
   of the 1,500th distinct group.
2. **Semantic score.** `sem = (cos − floor) / (top − floor)`: 1 for the best
   match, 0 for the best image of the 300th group (or the last candidate, when
   there are fewer groups). The floor is shallower than the candidates on
   purpose; a floor at the 1,500th group made similarity count for too little.
   When the top equals the floor (one candidate, or all alike), every
   candidate scores 1.
3. **Phrase bonus (+0.75).** The 200 best BM25 matches for the whole query
   (its words, in order) as a phrase in `name` or `search_text`, among the
   images the filters keep, get the bonus; those outside the candidates are
   added, scored by their own similarity on the same scale; one without a
   vector yet (mid-import or during a rebuild) sits at the floor. A common one-word
   query ("tavern") has hundreds of phrase matches, and only those 200 get it.
4. **Word bonus (+0.2 × share).** The share of the query's words (stopwords
   aside) found anywhere in the image's text, author included. Only the best
   image of each group that has any gets it, so one map's variants can't crowd
   out other maps.

The score is `sem` plus the bonuses. Semantic-only search uses `sem` alone;
text-only search uses its keyword rank (see [Text-Only Queries](#text-only-queries)).
If semantic search fails, or leaves no results (no vectors, or none above the
model's threshold), hybrid search falls back to text-only. The model's similarity threshold (0.15 for the CLIP `small` model,
0 for the SigLIP models) drops candidates below it after the floor is set, so
it can't move the floor.

**Pages.** A group ranks by its best image, and pages count groups, so
results always show `limit` distinct groups when there are that many. Image
search returns the ranked images from the first image of the page's first
group up to the first image of the next page's (other images of groups already
shown, ranked in between, included); `limit`, `offset` and `total` count
groups. `sort_by` orders the page, so sorting a search by name or date sorts
its best `limit` groups, not every match. Group search returns `limit` groups,
each with all its matching images, and shows only real groups (an ungrouped
image has no group to show).

The gallery's image view asks for 150 groups with a query (and the 500 newest
images without one): on a 43k library that is 330–1,070 images in ~0.4 s
(0.4–1.6 MB of JSON), where the 500 best images took ~0.3 s (0.7 MB)
before. 500 groups would be 1,650–3,500 images in ~0.8 s (2–5 MB).

**Filters.** When the filters leave at most 5,000 images, the vector search
runs over just those (a LanceDB prefilter, still exact), so a selective filter
gets a full set of candidates. Otherwise candidates, top and floor come from
the whole library, and the filters then narrow the candidates. Either way the
filters apply before the bonuses: the phrase matches and the best image per
group for the word bonus are chosen among the images the filters keep.

**Measured** on a 43k-image library with 1,768 GM queries judged by an LLM:
the previous Reciprocal Rank Fusion of filename BM25 (with an OR fallback and
alias expansion) and CLIP was 0.188 nDCG@10 below semantic-only search (0.34
below on queries of 6+ words), because word matches in filenames outranked
visual matches; filtering a 1,500-image pool after ranking left an author
with 75 images at recall@10 0.28. IDF-weighted words and alias expansion in
the word bonus made no measurable difference, so neither is used.

**Client-side scores.** The API returns these scores in `scores` (image
search) and `best_score` (group search). The relevance slider runs from 0 to 1
(1 = the query's best visual match); at 0 it shows everything, including
results below the floor, which score less than 0. It starts at 0.01
(one `RELEVANCE_STEP` up: the floor) unless the user saved another
value, so Edit all fits under its 500-group cap by default. Group search also returns
`best_scores`, every matching group's best score in rank order, so the client
can count the groups at or above the slider without loading them (Edit all,
design/frontend.md).

## SQL Filters

With a query, `rank_candidates` applies these to the candidates before the
keyword bonuses (or inside the vector search, see [Ranking](#ranking)); without
a query they apply to the whole library:

| Filter | Semantics |
|--------|-----------|
| `image_types` | IN filter (battlemap, scene) |
| `media_types` | IN filter (image, video) |
| `gridded` / `gridded_unknown` | Boolean / IS NULL |
| `grid_type` | Exact match (square, hex) |
| `authors` | OR across values |
| `exclude_authors` | NOT IN |
| `tags` | OR within category, AND across categories |
| `exclude_tags` | NOT IN (per tag) |
| `colors` | CIE76 delta E in SQL via `color_match_ids` (OR across colours) |

**Group browse** (no query) applies each filter separately as "the group has at
least one image that matches", so `image_types=scene&gridded=true` keeps a group with
one scene and a different gridded battlemap. Authors match the group's own author;
an `exclude_tags` entry keeps groups with at least one image without that tag.

**Large id sets.** Candidate pools can exceed SQLite's limit of 32,766 bound
parameters per statement on a large library, so they are passed as one JSON
parameter (`id_set()`, `json_each`) rather than as an `IN (?, ?, …)` list. Colour
matches never leave SQLite: they are an `IN (subquery)`.

## Loading and Query Counts

Search never loads full Image objects for every candidate: candidates are filtered
and sorted as `(id, name, created_at)` rows, then only the returned page is loaded
with `selectinload` (tags, colours) and `joinedload` (group). Group heroes, mosaics
and mosaic top-ups come from `row_number() OVER (PARTITION BY group_id …)` queries,
so each request costs a fixed number of queries whatever the page size (about 5–8;
`selectinload` adds one query per 500 images loaded). This is pinned by
`backend/tests/integration/test_query_counts.py`; response shapes and ordering are
pinned by golden tests (`test_search_characterisation.py`, regenerate with
`UPDATE_SEARCH_GOLDEN=1` only for intended changes).

To check a change at real-library scale, build a synthetic library and benchmark
the read paths: `uv run python -m stress_tests.library_scale build 56000 --db /tmp/lib.db`
then `... run --db /tmp/lib.db`.

## Colour Search

Every `colors` row stores its CIELAB (D65) coordinates in `lab_l`, `lab_a`, `lab_b`,
set by a `@validates("color_hex")` hook on the model (`backend/app/colorspace.py`
does the conversion), so every code path that creates a `Color` gets them; raw SQL
inserts (the stress library) must compute them too. Migration 024 added and
backfilled the columns.

A colour filter matches an image when any of its dominant colours is within
`color_distance_threshold` (app setting, CIE76 delta E, default 25) of any target
colour. `color_search.color_match_ids` builds the query: a range on `lab_l` that
`ix_colors_lab (lab_l, lab_a, lab_b, image_id)` answers, then the `lab_a`/`lab_b`
box and the exact squared distance, all from the covering index. Targets whose
`lab_l` ranges overlap share one range scan; separate scans would visit shared rows
once per target. Search embeds the query as `Image.id IN (subquery)`, so the ids
are never materialised in Python. `L*` leads the index because extracted map colours
are mostly low-chroma, so `a*`/`b*` ranges are less selective (checked with
`EXPLAIN QUERY PLAN` and timings on real colour distributions).

**Threshold.** Until migration 024 colour search used distance in an HSL cylinder
(default 0.35) from an in-memory numpy index refreshed on a TTL. The delta E
default was calibrated on dominant colours extracted from 3,000 real maps and
scenes: 25 gives the closest match counts to the old default (median ratio 1.0 for
colours taken from images, 1.2 for the filter palette; Jaccard overlap 0.80 and
0.43, since the two metrics have different shapes). The migration maps 0.35 to 25
and scales custom values by the same ratio. The metrics disagree most on greys and
pale tints: HSL treats a pale cream as fully saturated and far from white, and a
mid grey as close to white; delta E does the opposite.

That default is loose. With real colour distributions a grey target matches ~80% of
the library at delta E 25 (the old 0.35 matched about as many). Most index rows then
fall in the `L*` range, so at 56k images the colour query costs ~40 ms for one colour
and ~80 ms for three, and a colour-filtered browse is 70–140 ms slower than with
the old in-memory index (which was faster per query but reloaded the whole table,
~600 ms, every minute). At delta E 12 the query takes 10–30 ms, matches ~30%, and
browse is as fast as before. Benchmark with `stress_tests/library_scale.py`
(colour cases) before changing the default.

**Settings.** Settings → General → Colour match offers Close (12), Similar (25,
the default) and Broad (40) (`COLOR_MATCH_OPTIONS` in `SettingsTabContent.tsx`).
Any value from 0 to 100 can still be set through `PATCH /settings/`; a value that
isn't one of the three shows no option selected.

## FTS5 Index Maintenance

### Triggers (auto-sync)

Three SQLite triggers keep `image_fts` in sync with the `images` table:
- `image_fts_ai` — AFTER INSERT: adds new row to FTS
- `image_fts_ad` — AFTER DELETE: removes row from FTS
- `image_fts_au` — AFTER UPDATE: delete-then-insert (FTS5 content sync pattern)

### Maintenance Functions

| Function | Purpose |
|----------|---------|
| `backfill_search_text(db)` | Populate `search_text` for all images missing it. Drops triggers during bulk update, rebuilds afterwards |
| `fts_rebuild(db)` | Full FTS5 index rebuild (`INSERT INTO image_fts(image_fts) VALUES ('rebuild')`) |
| `rebuild_search_text(image, db)` | Single-image re-index after tag changes. Recalculates `search_text` and flushes to trigger `image_fts_au` |

## Key Files

| File | Responsibility |
|------|---------------|
| `backend/app/api/search.py` | Search API endpoints: parameter parsing, error mapping |
| `backend/app/services/search_service.py` | Filters, ranking, image/group search, facets |
| `backend/app/services/fts_service.py` | FTS5 query building, sanitization, phrase/word matches, index maintenance |
| `backend/app/services/clip_service.py` | CLIP model loading, text/image encoding |
| `backend/app/services/lancedb_service.py` | LanceDB disk-backed vector DB client |
| `backend/app/services/image_parser.py` | `build_search_text()`, filename/metadata parsing |
| `backend/app/services/color_search.py` | `color_match_ids`: SQL delta E colour search |
| `backend/app/colorspace.py` | sRGB hex to CIELAB conversion |
| `frontend/src/hooks/useGallerySearch.ts` | Search state management, prefix parsing |
| `frontend/src/components/GalleryHeader.tsx` | Search input UI, mode indicator icon |
| `frontend/src/lib/api/searchApi.ts` | API client for search endpoints |
| `backend/pipeline/ingest_process.py` | Embedding generation + LanceDB writes during ingest |
| `backend/pipeline/tasks/embedding_generation.py` | `batch_generate_clip_embeddings()` |
| `backend/pipeline/vector_reconcile.py` | SQLite/LanceDB id reconciliation (startup + every 24 h) |
| `backend/pipeline/write_new_embeddings.py` | Full LanceDB rebuild from stored images |
| `backend/pipeline/maintenance.py` | Scheduled SQLite + LanceDB backups, orphaned file sweep |
| `backend/app/services/deletion_service.py` | Cascade deletion (SQLite + LanceDB + filesystem) |
| `backend/alembic/versions/001_initial_schema.py` | FTS5 table + trigger creation |
| `backend/alembic/versions/015_search_ranking.py` | Tokenizer upgrade (diacritics) |
