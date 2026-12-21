"""Unit tests for search_service: ranking, group pages, id sets, mode flags."""

import numpy as np
import pytest
from sqlalchemy import func, select

import backend.app.services.search_service as search_service
from backend.app.models.database import Image, ImageGroup
from backend.app.services.search_service import (
    PHRASE_BONUS,
    WORD_BONUS,
    SearchFilters,
    SearchMode,
    id_set,
    rank_candidates,
    search_groups,
    search_images,
)


class _Vectors:
    """Fake LanceDB: each image's cosine similarity with any query is set directly."""

    def __init__(self):
        self.cos: dict[int, float] = {}
        self.searched: list = []  # the image_ids of each search

    def search_similar(self, query_embedding, limit=100, image_ids=None):
        self.searched.append(image_ids)
        hits = [
            {"image_id": i, "score": c}
            for i, c in self.cos.items()
            if image_ids is None or i in image_ids
        ]
        return sorted(hits, key=lambda h: -h["score"])[:limit]

    def get_embedding_arrays(self, image_ids):
        return {i: np.array([self.cos[i]], dtype=np.float32) for i in image_ids if i in self.cos}


class _Clip:
    def encode_text(self, query):
        return [1.0]  # with the 1-d vectors above, a dot product is the image's cosine


@pytest.fixture
def library(db_session, monkeypatch):
    """``add(name, cos, group=None, **columns)`` adds an image with that similarity."""
    vectors = _Vectors()
    monkeypatch.setattr(search_service, "get_clip_service", _Clip)
    monkeypatch.setattr(search_service, "get_lancedb_service", lambda: vectors)
    monkeypatch.setattr(search_service, "get_semantic_threshold", lambda model: 0.0)
    groups: dict[str, int] = {}

    def add(name: str, cos: float | None, group: str | None = None, **columns) -> int:
        if group is not None and group not in groups:
            row = ImageGroup(base_name=group)
            db_session.add(row)
            db_session.flush()
            groups[group] = row.id
        image = Image(
            name=name,
            filename=columns.pop("filename", f"{name}.jpg"),
            storage_key=f"{name}.jpg",
            search_text=name,
            group_id=groups.get(group) if group else None,
            **columns,
        )
        db_session.add(image)
        db_session.flush()
        if cos is not None:
            vectors.cos[image.id] = cos
        return image.id

    add.vectors = vectors  # type: ignore[attr-defined]
    return add


def _rank(db, query="cave", mode=SearchMode.SEMANTIC, filters=SearchFilters()):
    return rank_candidates(db, query, mode, filters)


class TestSemanticScore:
    def test_normalised_from_floor_to_top(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "FLOOR_GROUPS", 2)
        a, b, c = library("a", 0.5), library("b", 0.3), library("c", 0.1)
        assert _rank(db_session) == pytest.approx({a: 1.0, b: 0.0, c: -1.0})

    def test_floor_counts_groups_not_images(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "FLOOR_GROUPS", 2)
        a1, a2 = library("a1", 0.5, "A"), library("a2", 0.4, "A")
        b = library("b", 0.3, "B")
        assert _rank(db_session) == pytest.approx({a1: 1.0, a2: 0.5, b: 0.0})

    def test_a_single_match_scores_one(self, db_session, library):
        a = library("a", 0.4)
        assert _rank(db_session) == pytest.approx({a: 1.0})

    def test_floor_is_last_candidate_when_fewer_groups(self, db_session, library):
        a, b = library("a", 0.5), library("b", 0.3)
        assert _rank(db_session) == pytest.approx({a: 1.0, b: 0.0})

    def test_candidates_stop_at_first_image_of_last_group(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "CANDIDATE_GROUPS", 2)
        a1, b = library("a1", 0.9, "A"), library("b", 0.8, "B")
        library("a2", 0.7, "A")
        library("c", 0.6, "C")
        assert set(_rank(db_session)) == {a1, b}

    def test_ungrouped_images_are_groups_of_their_own(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "CANDIDATE_GROUPS", 2)
        a, b = library("a", 0.9), library("b", 0.8)
        library("c", 0.7)
        assert set(_rank(db_session)) == {a, b}


class TestKeywordBonuses:
    def test_phrase_match_outside_candidates_is_added(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "CANDIDATE_GROUPS", 2)
        cave, tunnel = library("Cave", 0.5), library("Tunnel", 0.3)
        shrine = library("Old Forest Shrine", 0.1)
        scores = _rank(db_session, "forest shrine", SearchMode.HYBRID)
        assert scores[cave] == pytest.approx(1.0)
        assert scores[tunnel] == pytest.approx(0.0)
        # sem (0.1 - 0.3) / 0.2 = -1, plus the phrase and every word of the query
        assert scores[shrine] == pytest.approx(-1.0 + PHRASE_BONUS + WORD_BONUS)

    def test_phrase_needs_the_whole_query_in_order(self, db_session, library):
        top = library("Cave", 0.5)
        apart = library("Shrine in a Forest", 0.3)
        scores = _rank(db_session, "forest shrine", SearchMode.HYBRID)
        assert scores[top] == pytest.approx(1.0)
        assert scores[apart] == pytest.approx(0.0 + WORD_BONUS)

    def test_phrase_match_without_a_vector_sits_at_the_floor(self, db_session, library):
        library("Cave", 0.5)
        library("Tunnel", 0.3)
        lair = library("Dragon Lair", None)  # imported, not embedded yet
        scores = _rank(db_session, "dragon lair", SearchMode.HYBRID)
        assert scores[lair] == pytest.approx(0.0 + PHRASE_BONUS + WORD_BONUS)

    def test_phrase_matches_name_and_tags_not_filename_or_author(self, db_session, library):
        library("Cave", 0.5)
        by_file = library("Map", 0.3, filename="forest_shrine.jpg")
        by_author = library("Plan", 0.3, author="Forest Shrine")
        scores = _rank(db_session, "forest shrine", SearchMode.HYBRID)
        # the words still count towards the word bonus
        assert scores[by_file] == pytest.approx(WORD_BONUS)
        assert scores[by_author] == pytest.approx(WORD_BONUS)

    def test_word_bonus_for_best_image_of_each_group_only(self, db_session, library):
        day, night = library("Forest Day", 0.5, "G"), library("Forest Night", 0.4, "G")
        ruin = library("Forest Ruin", 0.3)
        # Stopwords don't count: "cave" and "forest" are half the query each.
        scores = _rank(db_session, "a cave in the forest", SearchMode.HYBRID)
        half = WORD_BONUS / 2
        assert scores == pytest.approx({day: 1.0 + half, night: 0.5, ruin: 0.0 + half})

    def test_semantic_only_has_no_bonuses(self, db_session, library):
        a, b = library("Forest Shrine", 0.5), library("b", 0.3)
        assert _rank(db_session, "forest shrine") == pytest.approx({a: 1.0, b: 0.0})


class TestFiltersBeforeBonuses:
    def test_word_bonus_goes_to_best_image_the_filters_keep(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "PREFILTER_MAX_IMAGES", 0)  # filter afterwards
        library("Forest Day", 0.5, "G", image_type="scene")
        night = library("Forest Night", 0.4, "G", image_type="battlemap")
        cave = library("Cave", 0.3, image_type="battlemap")
        scores = _rank(db_session, "forest", SearchMode.HYBRID, SearchFilters(("battlemap",)))
        # sem is still normalised over everything searched: top 0.5, floor 0.3
        assert scores == pytest.approx({night: 0.5 + PHRASE_BONUS + WORD_BONUS, cave: 0.0})

    def test_phrase_matches_outside_the_filters_are_not_added(self, db_session, library):
        cave = library("Cave", 0.5, image_type="battlemap")
        library("Forest Shrine", 0.1, image_type="scene")
        scores = _rank(
            db_session, "forest shrine", SearchMode.HYBRID, SearchFilters(("battlemap",))
        )
        assert set(scores) == {cave}

    def test_text_only_scores_follow_keyword_rank_among_filtered(self, db_session, library):
        library("Ruined Temple", None, image_type="scene")
        both = library("Ruined Temple Gate", None, image_type="battlemap")
        one = library("Temple", None, image_type="battlemap")
        scores = _rank(db_session, "ruined temple", SearchMode.TEXT, SearchFilters(("battlemap",)))
        assert set(scores) == {both, one}
        assert scores[both] > scores[one] > 0

    def test_phrase_cap_counts_only_images_the_filters_keep(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "PHRASE_IMAGES", 1)
        library("Forest Shrine", 0.2, image_type="scene")  # the best BM25 match
        library("Cave", 0.5, image_type="battlemap")
        shrine_map = library("Forest Shrine Battle Map", 0.3, image_type="battlemap")
        scores = _rank(
            db_session, "forest shrine", SearchMode.HYBRID, SearchFilters(("battlemap",))
        )
        assert scores[shrine_map] == pytest.approx(0.0 + PHRASE_BONUS + WORD_BONUS)

    def test_keyword_scores_stay_above_the_relevance_slider(self, db_session, library):
        """Keyword ranks have no similarity to threshold, so even rank 150 scores above 1."""
        for n in range(150):
            library(f"Cave {n}", None)
        scores = _rank(db_session, "cave", SearchMode.TEXT)
        assert len(scores) == 150
        assert min(scores.values()) > 1


class TestThreshold:
    def test_floor_is_set_before_the_model_threshold(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "FLOOR_GROUPS", 3)
        monkeypatch.setattr(search_service, "get_semantic_threshold", lambda model: 0.3)
        a, b = library("a", 0.5), library("b", 0.4)
        library("c", 0.2)  # below the threshold: not a result, but still the floor
        assert _rank(db_session) == pytest.approx({a: 1.0, b: 2 / 3})

    def test_hybrid_falls_back_to_keywords_when_nothing_passes(
        self, db_session, library, monkeypatch
    ):
        monkeypatch.setattr(search_service, "get_semantic_threshold", lambda model: 0.9)
        library("Cave", 0.5)
        tunnel = library("Tunnel", 0.4)
        assert set(_rank(db_session, "dark tunnel", SearchMode.HYBRID)) == {tunnel}
        assert _rank(db_session, "dark tunnel", SearchMode.SEMANTIC) == {}


class TestPrefilter:
    def test_selective_filters_restrict_the_vector_search(self, db_session, library):
        mine = {library("a", 0.5, author="Me"), library("b", 0.4, author="Me")}
        library("c", 0.9, author="Other")
        scores = _rank(db_session, filters=SearchFilters(authors=("Me",)))
        assert set(library.vectors.searched[-1]) == mine
        assert set(scores) == mine
        assert max(scores.values()) == pytest.approx(1.0)  # normalised among the filtered

    def test_broad_filters_search_everything(self, db_session, library, monkeypatch):
        monkeypatch.setattr(search_service, "PREFILTER_MAX_IMAGES", 1)
        library("a", 0.5, author="Me")
        library("b", 0.4, author="Me")
        _rank(db_session, filters=SearchFilters(authors=("Me",)))
        assert library.vectors.searched[-1] is None

    def test_no_filters_search_everything(self, db_session, library):
        library("a", 0.5)
        _rank(db_session)
        assert library.vectors.searched[-1] is None

    def test_filters_leaving_nothing_skip_the_search(self, db_session, library):
        library("a", 0.5)
        assert _rank(db_session, filters=SearchFilters(authors=("Nobody",))) == {}
        assert library.vectors.searched == []


class TestGroupPages:
    def _search(self, db, limit, offset=0):
        return search_images(
            db, "cave", SearchMode.SEMANTIC, SearchFilters(), "relevance", "desc", limit, offset
        )

    def test_image_page_holds_limit_groups(self, db_session, library):
        g1, solo1, g2 = library("g1", 0.9, "G"), library("solo1", 0.85), library("g2", 0.8, "G")
        solo2, g3 = library("solo2", 0.7), library("g3", 0.5, "G")
        page = self._search(db_session, limit=2)
        # G's third image ranks below solo2, so it falls on the page that shows solo2
        assert [image.id for image in page.images] == [g1, solo1, g2]
        assert page.total == 3  # G and two ungrouped images
        next_page = self._search(db_session, limit=2, offset=2)
        assert [image.id for image in next_page.images] == [solo2, g3]

    def test_group_page_ranks_groups_by_best_image(self, db_session, library):
        library("a1", 0.5, "A")
        b1, b2 = library("b1", 0.9, "B"), library("b2", 0.2, "B")
        library("solo", 0.95)  # can't be shown as a group
        page = search_groups(db_session, "cave", SearchMode.SEMANTIC, SearchFilters(), 1, 0, True)
        assert page.total_groups == 2
        [group] = page.groups
        assert group.base_name == "B"
        assert group.all_image_ids == [b1, b2]
        assert group.matching_scenes == 2
        # every group's best score, beyond this page: (0.9 - 0.2) / 0.75 and (0.5 - 0.2) / 0.75
        assert page.best_scores == pytest.approx([0.7 / 0.75, 0.3 / 0.75])


@pytest.mark.parametrize(
    ("text_only", "semantic_only", "mode"),
    [
        (False, False, SearchMode.HYBRID),
        (True, False, SearchMode.TEXT),
        (False, True, SearchMode.SEMANTIC),
        (True, True, SearchMode.TEXT),
    ],
)
def test_search_mode_from_flags(text_only, semantic_only, mode):
    assert SearchMode.from_flags(text_only=text_only, semantic_only=semantic_only) is mode


def test_id_set_handles_more_ids_than_sqlite_bound_parameters(db_session):
    """Colour matches and candidate pools can exceed SQLite's 32766-parameter limit."""
    for n in (1, 2, 39_999):
        db_session.add(Image(id=n, filename=f"{n}.jpg", storage_key=f"{n}.jpg"))
    db_session.flush()
    ids = range(1, 40_000)
    count = db_session.scalar(select(func.count()).where(Image.id.in_(id_set(ids))))
    assert count == 3
