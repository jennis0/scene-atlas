"""Unit tests for the FTS search service.

Covers:
- _sanitize_fts_query(): strips FTS5 boolean operators and special chars
- fts_search(): returns (image_id, score) pairs from the FTS5 index
- backfill_search_text(): populates search_text for images that are missing it
"""

from sqlalchemy import text

from backend.app.models.database import Image
from backend.app.services.fts_service import (
    _parse_fts_tokens,
    _sanitize_fts_query,
    backfill_search_text,
    fts_search,
    phrase_matches,
    query_words,
    word_matches,
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_image(name, filename=None, author="Author", key=None, image_type="battlemap"):
    """Construct a minimal Image ORM object suitable for test DB insertion."""
    if filename is None:
        filename = name.replace(" ", "_") + ".jpg"
    if key is None:
        key = filename
    return Image(
        name=name,
        filename=filename,
        author=author,
        storage_key=key,
        media_type="image",
        image_type=image_type,
    )


# ---------------------------------------------------------------------------
# TestSanitizeFtsQuery
# ---------------------------------------------------------------------------


class TestSanitizeFtsQuery:
    """Pure unit tests for _sanitize_fts_query -- no DB required."""

    def test_plain_words_unchanged(self):
        """Plain words with no special syntax pass through unchanged."""
        assert _sanitize_fts_query("forest night") == "forest night"

    def test_removes_AND_operator(self):
        """Uppercase AND is stripped; surrounding words remain."""
        assert _sanitize_fts_query("forest AND night") == "forest night"

    def test_removes_OR_operator(self):
        """Uppercase OR is stripped; surrounding words remain."""
        assert _sanitize_fts_query("forest OR night") == "forest night"

    def test_removes_NOT_operator(self):
        """Uppercase NOT is stripped; the following word remains."""
        assert _sanitize_fts_query("NOT underground") == "underground"

    def test_lowercase_operators_preserved(self):
        """Lowercase and/or/not are plain words in FTS5 and must be kept."""
        result = _sanitize_fts_query("and or not")
        assert "and" in result
        assert "or" in result
        assert "not" in result

    def test_removes_special_chars(self):
        """Parentheses and similar punctuation are removed."""
        assert _sanitize_fts_query("mine (underground)") == "mine underground"

    def test_preserves_quoted_phrase(self):
        """A balanced quoted phrase is preserved for FTS5 phrase matching."""
        assert _sanitize_fts_query('"forest night"') == '"forest night"'

    def test_mixed_phrase_and_words(self):
        """Quoted phrases and loose words coexist in the sanitized output."""
        assert _sanitize_fts_query('"forest shrine" cave') == '"forest shrine" cave'

    def test_single_word_phrase_degrades(self):
        """A single-word quoted phrase degrades to a plain term."""
        assert _sanitize_fts_query('"forest"') == "forest"

    def test_unbalanced_quotes_stripped(self):
        """Unbalanced (unclosed) quotes are treated as loose words."""
        assert _sanitize_fts_query('"forest shrine') == "forest shrine"

    def test_multiple_phrases(self):
        """Multiple quoted phrases are all preserved."""
        result = _sanitize_fts_query('"dark cave" "forest shrine"')
        assert '"dark cave"' in result
        assert '"forest shrine"' in result

    def test_empty_phrase_ignored(self):
        """An empty phrase ('""') is discarded."""
        assert _sanitize_fts_query('""') == ""

    def test_phrase_with_special_chars_inside(self):
        """Special chars inside a phrase are stripped but the phrase is kept."""
        assert _sanitize_fts_query('"forest (shrine)"') == '"forest shrine"'

    def test_collapses_whitespace(self):
        """Multiple spaces are collapsed to a single space and stripped."""
        assert _sanitize_fts_query("  forest   night  ") == "forest night"

    def test_empty_string_returns_empty(self):
        assert _sanitize_fts_query("") == ""

    def test_whitespace_only_returns_empty(self):
        assert _sanitize_fts_query("   ") == ""

    def test_asterisk_removed(self):
        """Asterisk (FTS5 prefix operator) is stripped."""
        assert _sanitize_fts_query("forest*") == "forest"

    def test_caret_removed(self):
        """Caret (FTS5 boost operator) is stripped."""
        assert _sanitize_fts_query("^forest") == "forest"


# ---------------------------------------------------------------------------
# TestParseFtsTokens
# ---------------------------------------------------------------------------


class TestParseFtsTokens:
    """Pure unit tests for _parse_fts_tokens -- no DB required."""

    def test_single_word(self):
        assert _parse_fts_tokens("cave") == ["cave"]

    def test_multiple_words(self):
        assert _parse_fts_tokens("forest cave") == ["forest", "cave"]

    def test_phrase_token(self):
        assert _parse_fts_tokens('"forest shrine"') == ['"forest shrine"']

    def test_mixed_phrase_and_words(self):
        assert _parse_fts_tokens('"forest shrine" cave') == ['"forest shrine"', "cave"]

    def test_empty_string(self):
        assert _parse_fts_tokens("") == []


# ---------------------------------------------------------------------------
# TestQueryWords
# ---------------------------------------------------------------------------


class TestQueryWords:
    """Pure unit tests for query_words -- no DB required."""

    def test_lower_cases_words_in_order(self):
        assert query_words("Forest Cave") == ["forest", "cave"]

    def test_quotes_and_syntax_dropped(self):
        assert query_words('"forest shrine" (cave)*') == ["forest", "shrine", "cave"]

    def test_operators_are_plain_words(self):
        assert query_words("forest AND cave") == ["forest", "and", "cave"]

    def test_quoted_phrase_keeps_its_place(self):
        assert query_words('ruined "forest shrine"') == ["ruined", "forest", "shrine"]

    def test_empty_string(self):
        assert query_words("") == []


# ---------------------------------------------------------------------------
# TestFtsSearch
# ---------------------------------------------------------------------------


class TestFtsSearch:
    """Integration tests for fts_search() -- require a real SQLite DB."""

    def test_empty_query_returns_empty_list(self, db_session):
        """An empty query string must return [] without touching the DB."""
        result = fts_search(db_session, "")
        assert result == []

    def test_whitespace_query_returns_empty_list(self, db_session):
        """A whitespace-only query is treated as empty."""
        result = fts_search(db_session, "  ")
        assert result == []

    def test_returns_matching_image(self, db_session):
        """An image with matching text in its name is found by fts_search."""
        img = _make_image("TestMap Night", key="testmapnight.jpg")
        db_session.add(img)
        db_session.commit()

        # Backfill search_text so the FTS index has content.
        backfill_search_text(db_session)

        results = fts_search(db_session, "night")
        assert len(results) >= 1
        image_ids = [row[0] for row in results]
        assert img.id in image_ids

    def test_limit_respected(self, db_session):
        """The limit parameter caps the number of rows returned."""
        for i in range(5):
            img = _make_image(f"Forest Map {i}", key=f"forestmap{i}.jpg")
            db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, "forest", limit=2)
        assert len(results) <= 2

    def test_returns_list_of_tuples(self, db_session):
        """Each result item must be a 2-tuple of (int image_id, float score)."""
        img = _make_image("Cave River Night", key="caverivern.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, "cave")
        assert len(results) >= 1
        image_id, score = results[0]
        assert isinstance(image_id, int)
        assert isinstance(score, float)

    def test_no_match_returns_empty(self, db_session):
        """A query with no matching images returns an empty list."""
        results = fts_search(db_session, "zzznomatch")
        assert results == []

    def test_phrase_matches_adjacent_words(self, db_session):
        """A quoted phrase matches only when words are adjacent in order."""
        img = _make_image("Forest Shrine Map", key="phrasematch1.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, '"Forest Shrine"')
        image_ids = [row[0] for row in results]
        assert img.id in image_ids

    def test_phrase_rejects_wrong_order(self, db_session):
        """A quoted phrase does not match when words appear in reverse order."""
        img = _make_image("Shrine Forest Map", key="phraseorder1.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, '"Forest Shrine"')
        image_ids = [row[0] for row in results]
        assert img.id not in image_ids

    def test_phrase_rejects_non_adjacent(self, db_session):
        """A quoted phrase does not match when words are separated by other words."""
        img = _make_image("Forest Dark Shrine", key="phrasenonadj1.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, '"Forest Shrine"')
        image_ids = [row[0] for row in results]
        assert img.id not in image_ids


class TestFtsSearchPartialMatches:
    def test_all_words_first_then_any_word(self, db_session):
        both = _make_image("Ruined Temple", key="t1.jpg")
        one = _make_image("Temple Gate", key="t2.jpg")
        db_session.add_all([one, both])
        db_session.commit()
        backfill_search_text(db_session)

        assert [i for i, _ in fts_search(db_session, "ruined temple")] == [both.id, one.id]

    def test_long_query_falls_back_to_any_word(self, db_session):
        img = _make_image("Swamp Temple", key="t3.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        results = fts_search(db_session, "ruined temple in a swamp at night")
        assert [i for i, _ in results] == [img.id]

    def test_apostrophe(self, db_session):
        possessive = _make_image("Dragon's Lair", key="d1.jpg")
        plain = _make_image("Dragon Lair", key="d2.jpg")
        db_session.add_all([possessive, plain])
        db_session.commit()
        backfill_search_text(db_session)

        ids = [i for i, _ in fts_search(db_session, "dragon's lair")]
        assert ids[0] == possessive.id
        assert plain.id in ids


class TestPhraseAndWordMatches:
    def test_phrase_matches_adjacent_words_only(self, db_session):
        hit = _make_image("Old Forest Shrine", key="p1.jpg")
        apart = _make_image("Forest Glade Shrine", key="p2.jpg")
        db_session.add_all([hit, apart])
        db_session.commit()
        backfill_search_text(db_session)

        assert phrase_matches(db_session, ["forest", "shrine"], 10) == [hit.id]

    def test_operator_words_are_matched_as_words(self, db_session):
        img = _make_image("Forest and Cave", key="op1.jpg")
        db_session.add(img)
        db_session.commit()
        backfill_search_text(db_session)

        words = query_words("forest AND cave")
        assert phrase_matches(db_session, words, 10) == [img.id]
        assert word_matches(db_session, "not") == set()
        assert word_matches(db_session, "and") == {img.id}

    def test_word_matches_any_column(self, db_session):
        by_name = _make_image("Forest", key="w1.jpg")
        by_author = _make_image("Map", author="Forest Studio", key="w2.jpg")
        other = _make_image("Cave", key="w3.jpg")
        db_session.add_all([by_name, by_author, other])
        db_session.commit()
        backfill_search_text(db_session)

        assert word_matches(db_session, "forest") == {by_name.id, by_author.id}


# ---------------------------------------------------------------------------
# TestBackfillSearchText
# ---------------------------------------------------------------------------


class TestBackfillSearchText:
    """Integration tests for backfill_search_text() -- require a real SQLite DB."""

    def test_backfills_missing_search_text(self, db_session):
        """An image with search_text=None gets its search_text populated."""
        img = _make_image("TestMap Night", key="backfill1.jpg")
        db_session.add(img)
        db_session.commit()
        assert img.search_text is None

        count = backfill_search_text(db_session)

        assert count == 1
        row = db_session.execute(
            text("SELECT search_text FROM images WHERE id = :id"), {"id": img.id}
        ).fetchone()
        assert row[0] is not None
        assert row[0] != ""

    def test_skips_images_with_existing_search_text(self, db_session):
        """Images that already have search_text are skipped (count=0)."""
        img = _make_image("Desert Canyon", key="preloaded.jpg")
        img.search_text = "pre-existing content"
        db_session.add(img)
        db_session.commit()

        count = backfill_search_text(db_session)
        assert count == 0

    def test_idempotent(self, db_session):
        """Calling backfill twice: first call returns 1, second returns 0."""
        img = _make_image("Forest River", key="idempotent1.jpg")
        db_session.add(img)
        db_session.commit()

        first = backfill_search_text(db_session)
        second = backfill_search_text(db_session)

        assert first == 1
        assert second == 0

    def test_includes_author_in_search_text(self, db_session):
        """The author name is included in the generated search_text."""
        img = _make_image("Cave Map", author="JohnDoe", key="authortest.jpg")
        db_session.add(img)
        db_session.commit()

        backfill_search_text(db_session)

        row = db_session.execute(
            text("SELECT search_text FROM images WHERE id = :id"), {"id": img.id}
        ).fetchone()
        assert "JohnDoe" in row[0] or "John" in row[0]

    def test_camelcase_split_in_search_text(self, db_session):
        """CamelCase names are split so each word is individually searchable."""
        img = _make_image("TestMap", key="camelcase1.jpg")
        db_session.add(img)
        db_session.commit()

        backfill_search_text(db_session)

        row = db_session.execute(
            text("SELECT search_text FROM images WHERE id = :id"), {"id": img.id}
        ).fetchone()
        search_text = row[0]
        # build_search_text splits CamelCase: 'TestMap' -> 'Test Map'
        assert "Test" in search_text
        assert "Map" in search_text


# ---------------------------------------------------------------------------
# parse_tag_vocab_entries
# ---------------------------------------------------------------------------


class TestParseTagVocabEntries:
    def test_string_entry(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        result = parse_tag_vocab_entries(["rain", "snow"])
        assert result == {"rain": "rain", "snow": "snow"}

    def test_dict_entry_with_aliases(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        result = parse_tag_vocab_entries([{"value": "rain", "aliases": ["rainy", "raining"]}])
        assert result["rain"] == "rain"
        assert result["rainy"] == "rain"
        assert result["raining"] == "rain"

    def test_dict_entry_missing_value_skipped(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        result = parse_tag_vocab_entries([{"value": "", "aliases": ["x"]}])
        assert result == {}

    def test_skips_malformed_entries(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        result = parse_tag_vocab_entries([42, None, "valid"])
        assert "valid" in result
        assert len(result) == 1

    def test_lowercases_all_keys(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        result = parse_tag_vocab_entries(["RAIN", {"value": "SNOW", "aliases": ["SNOWY"]}])
        assert "rain" in result
        assert "snow" in result
        assert "snowy" in result

    def test_empty_list_returns_empty(self):
        from backend.app.services.image_parser import parse_tag_vocab_entries

        assert parse_tag_vocab_entries([]) == {}
