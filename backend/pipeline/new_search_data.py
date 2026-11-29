"""Prepare a fresh Search data folder before the desktop app switches to it
(design/library-setup.md §6.1). Desktop app only.

Two uses, both from Settings when Search data is changed to a folder with no library:

- **Rebuild index here** (``reindex``): export the library's metadata into the folder's
  ``rebuild/staged.jsonl``. On the restart the backend finds no database and a staged
  export, and builds the library straight into place (``library_rebuild.build_in_place``),
  keeping the Imported images folder and its library id. Search data that's derived (vectors,
  thumbnails, search text) is made again after startup. The old Search data folder is left
  as it was.
- **New library**: nothing to stage; a stale staged export is removed, so the restart opens
  an empty library rather than building one.

Both copy the downloaded models across, so the new folder doesn't download them again.
"""

from __future__ import annotations

import logging
import shutil
from collections.abc import Callable
from pathlib import Path

logger = logging.getLogger(__name__)

JOB_NAME = "Preparing search data folder"
MODELS = "models"
DATABASE = "battlemap.db"
STAGED = Path("rebuild") / "staged.jsonl"  # as library_rebuild.staged_path(), in the target

ProgressFn = Callable[[int, int, str | None], None]


class PrepareError(ValueError):
    """The folder can't be used (shown to the user as is)."""


def check_target(raw: str) -> Path:
    """The folder, checked: absolute, apart from the library's folders, and holding no
    library. Raises ``PrepareError``."""
    from backend.app.config import settings
    from backend.app.library_identity import MARKER_FILENAME, inside_any

    target = Path(raw)
    if not target.is_absolute():
        raise PrepareError(f"Not an absolute path: {raw}")
    target = target.resolve()
    current = [settings.data_dir, settings.store_images_dir, settings.linked_library_dir]
    if inside_any(target, current):
        raise PrepareError(f"{target} is inside the library's folders")
    if inside_any(settings.data_dir, [target]) or inside_any(settings.store_images_dir, [target]):
        raise PrepareError(f"{target} contains the library's folders")
    if (target / DATABASE).exists() or (target / MARKER_FILENAME).exists():
        raise PrepareError(f"{target} already holds a library")
    parent = target if target.exists() else target.parent
    if not parent.is_dir():
        raise PrepareError(f"Folder not found: {parent}")
    return target


def _copy_models(source: Path, target: Path, progress_fn: ProgressFn | None) -> int:
    """Copy the downloaded models, skipping files already there at the same size (a
    re-run). Returns how many files were copied."""
    if not source.is_dir():
        return 0
    files = [p for p in source.rglob("*") if p.is_file()]
    copied = 0
    for done, src in enumerate(files, 1):
        dst = target / src.relative_to(source)
        if not (dst.is_file() and dst.stat().st_size == src.stat().st_size):
            dst.parent.mkdir(parents=True, exist_ok=True)
            part = dst.with_name(dst.name + ".part")
            shutil.copy2(src, part)
            part.replace(dst)
            copied += 1
        if progress_fn:
            progress_fn(done, len(files), "Copying the search models")
    return copied


def prepare(target: Path, reindex: bool, progress_fn: ProgressFn | None = None) -> dict:
    """The job: copy the models into *target*, then stage the export (``reindex``) or
    remove a stale one."""
    from backend.app.config import settings
    from backend.pipeline.metadata_export import export_metadata

    target.mkdir(parents=True, exist_ok=True)
    models = _copy_models(settings.data_dir / MODELS, target / MODELS, progress_fn)
    staged = target / STAGED
    images = None
    if reindex:
        images = export_metadata(staged, progress_fn=progress_fn)["images"]
    else:
        staged.unlink(missing_ok=True)
    logger.info("Prepared %s: %d model files copied, %s images staged", target, models, images)
    return {"app_data": str(target), "reindex": reindex, "images": images}
