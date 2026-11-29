"""A fresh Search data folder from Settings (design/library-setup.md §6.1): the models are
copied across, and Rebuild index here stages an export that builds the library into place
on the restart."""

import json
import shutil

import pytest

from backend.app.config import settings
from backend.app.library_identity import MARKER_FILENAME
from backend.app.models import Image
from backend.app.models.database import AppSetting
from backend.pipeline import library_rebuild as lr
from backend.pipeline import new_search_data as nsd

from . import test_import_metadata as round_trip
from .test_rebuild import _snapshot

library = round_trip.library
URL = "/api/v1/library/search-data/prepare"


@pytest.fixture
def models(monkeypatch, tmp_path):
    """A downloaded model in the app data folder."""
    data = tmp_path / "Data"
    (data / "models" / "clip").mkdir(parents=True)
    (data / "models" / "clip" / "manifest.json").write_text("{}")
    (data / "models" / "clip" / "visual.onnx").write_bytes(b"weights")
    monkeypatch.setattr(settings, "data_dir", data)
    return data


class TestCheckTarget:
    def test_an_empty_folder_elsewhere_is_fine(self, models, tmp_path):
        assert nsd.check_target(str(tmp_path / "Fresh")) == (tmp_path / "Fresh").resolve()

    @pytest.mark.parametrize(
        "where", ["relative", "inside app data", "contains app data", "inside store"]
    )
    def test_refused(self, models, tmp_path, where):
        raw = {
            "relative": "Fresh",
            "inside app data": str(models / "Fresh"),
            "contains app data": str(tmp_path),
            "inside store": str(settings.store_images_dir / "Fresh"),
        }[where]
        with pytest.raises(nsd.PrepareError):
            nsd.check_target(raw)

    @pytest.mark.parametrize("name", [nsd.DATABASE, MARKER_FILENAME])
    def test_a_folder_holding_a_library_is_refused(self, models, tmp_path, name):
        (tmp_path / "Other").mkdir()
        (tmp_path / "Other" / name).write_text("{}")
        with pytest.raises(nsd.PrepareError, match="already holds a library"):
            nsd.check_target(str(tmp_path / "Other"))

    def test_a_missing_parent_is_refused(self, models, tmp_path):
        with pytest.raises(nsd.PrepareError, match="not found"):
            nsd.check_target(str(tmp_path / "No" / "Such"))


def test_a_new_library_gets_the_models_and_no_stale_export(models, tmp_path):
    target = tmp_path / "Fresh"
    (target / "rebuild").mkdir(parents=True)
    (target / nsd.STAGED).write_text("from an earlier rebuild")
    result = nsd.prepare(target, reindex=False)
    assert result == {"app_data": str(target), "reindex": False, "images": None}
    assert (target / "models" / "clip" / "visual.onnx").read_bytes() == b"weights"
    assert not (target / nsd.STAGED).exists()  # the restart opens an empty library
    nsd.prepare(target, reindex=False)  # a re-run is fine


def test_rebuild_index_here_stages_an_export_that_rebuilds_the_library(
    api, library, models, tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "vector_db_path", api.vectors._path)
    before = _snapshot(api)
    target = tmp_path / "Fresh"
    result = nsd.prepare(target, reindex=True)
    assert result["images"] == len(before)
    assert (target / "models" / "clip" / "manifest.json").is_file()

    # The restart on the new folder: no database there, the export staged
    lost = tmp_path / "old.db"
    lr.live_db().rename(lost)
    lr.staged_path().parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(target / nsd.STAGED, lr.staged_path())
    try:
        assert lr.build_in_place() is not None
        assert _snapshot(api) == before
    finally:
        shutil.rmtree(lr.rebuild_dir(), ignore_errors=True)


def test_a_library_built_in_place_keeps_its_model(api, library, tmp_path, monkeypatch):
    """Not the default: there's no install to keep one from."""
    from backend.pipeline import metadata_export as me

    monkeypatch.setattr(settings, "vector_db_path", api.vectors._path)
    with api.SessionLocal() as db:
        db.merge(AppSetting(key="active_model", value_json=json.dumps("clip-large")))
        db.commit()
    export = tmp_path / "backup.jsonl.gz"
    me.export_metadata(export)
    lost = tmp_path / "old.db"
    lr.live_db().rename(lost)
    lr.staged_path().parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(export, lr.staged_path())
    try:
        lr.build_in_place()
        with api.SessionLocal() as db:
            assert json.loads(db.get_one(AppSetting, "active_model").value_json) == "clip-large"
    finally:
        shutil.rmtree(lr.rebuild_dir(), ignore_errors=True)


class TestApi:
    @pytest.fixture(autouse=True)
    def _desktop(self, monkeypatch):
        monkeypatch.setattr(settings, "app_mode", "app")

    def test_starts_the_job(self, api, models, tmp_path):
        response = api.client.post(
            URL, json={"app_data": str(tmp_path / "Fresh"), "reindex": False}
        )
        assert response.status_code == 202 and response.json()["job_id"]

    def test_not_on_a_server(self, api, models, tmp_path, monkeypatch):
        monkeypatch.setattr(settings, "app_mode", "server")
        response = api.client.post(
            URL, json={"app_data": str(tmp_path / "Fresh"), "reindex": False}
        )
        assert response.status_code == 404

    def test_a_bad_folder_is_refused(self, api, models):
        response = api.client.post(URL, json={"app_data": str(models), "reindex": False})
        assert response.status_code == 422 and "inside" in response.json()["detail"]

    def test_rebuild_waits_for_an_import(self, api, library, models, tmp_path):
        """Images not yet grouped aren't exported: the rebuild would set their files aside."""
        images, _forest = library
        with api.SessionLocal() as db:
            db.get_one(Image, images["Harbour.png"]).awaiting_grouping = True
            db.commit()
        body = {"app_data": str(tmp_path / "Fresh"), "reindex": True}
        response = api.client.post(URL, json=body)
        assert response.status_code == 409 and "import" in response.json()["detail"]
        # A new library doesn't read this one
        body["reindex"] = False
        assert api.client.post(URL, json=body).status_code == 202


def test_inspect_names_the_refusal(api, library, tmp_path, monkeypatch):
    """Settings offers its actions by the refusal's code, not its text."""
    monkeypatch.setattr(settings, "app_mode", "app")
    from backend.app.library_identity import Marker, write_marker

    store = tmp_path / "Store"
    store.mkdir()
    write_marker(store, Marker("12345678-1234-5678-1234-567812345678", "store", {}))
    (tmp_path / "Fresh").mkdir()
    body = {"app_data": str(tmp_path / "Fresh"), "store": str(store)}
    result = api.client.post("/api/v1/library/inspect", json=body).json()
    assert result["outcome"] == "error"
    assert result["refusal"] == "app_data_not_here"
