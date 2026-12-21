# How Search Works

The detail behind [Searching](/guide/searching), for anyone tuning results or curious about why an image ranks where it does.

## How Results Are Ranked

A query with no prefix is ranked by what the images look like, with a boost for matching words:

1. **Visual.** The query becomes an embedding with the active [search model](/deploy/configuration#model-details), compared with every image's embedding. Similarity is rescaled for each search: 1 is the best match and 0 is the best image of the 300th best map, so scores mean the same thing whatever the query.
2. **Phrase.** An image whose name or tags contain your whole search, word for word, gets +0.75 if it is among the 200 best such matches by keyword score (BM25). Such images are found even when they look nothing like the description. A common one-word search like "tavern" has hundreds of matches, and only those 200 get the boost.
3. **Words.** An image gets up to +0.2 for the share of your words (ignoring "a", "the", "of" and the like) found in its name, filename, author or tags, counted once per map so that one map's twenty variants don't push out everything else.

Words are matched by SQLite FTS5: they are stemmed ("running" matches "run") and accents are ignored. `AND`, `OR` and `NOT` are dropped.

Results come a map at a time: a map ranks by its best image, and a page always shows as many different maps as it can. Variants of the same map are kept together in the **grouped** view and shown individually otherwise. Images that aren't in a group count as maps of their own.

When filters leave at most 5,000 images, the visual search looks at only those images, so a narrow filter (one author, say) still finds its best matches.

`~` uses the visual match alone. `=` matches words only: images with every word come first, then images with any of them, and a quoted phrase must appear word for word.

Sorting a search by name or date reorders its best matches (the maps on the page); it doesn't sort every image that matched.

The **Relevance** slider filters on these scores in the browser, from 0 (everything) to 1 (the best visual match); it doesn't re-run the search. It starts at 0.01, the floor, which keeps about the 300 best maps plus any whose name matches. If the visual search can't run (the model isn't loaded, or images aren't embedded yet), results are ranked by keywords alone and the slider doesn't hide any of them.

## Colour Matching

At import, each image's pixels are sampled and clustered (k-means) into 5 dominant colours, stored in the CIELAB colour space.

A colour filter matches an image when any of its dominant colours is within a CIE76 delta E of the chosen colour. Delta E is the straight-line distance in LAB: about 2 is barely noticeable, about 10 is clearly a similar shade.

| Settings → Colour match | Delta E |
|-------------------------|---------|
| Close | 12 |
| Similar (default) | 25 |
| Broad | 40 |

Any value from 0 to 100 can be set with `color_distance_threshold` through the [settings API](/deploy/configuration#runtime-settings). The number of colours and the clustering are set there too.

## Search Models

Larger models understand descriptions better but make importing slower, and changing model re-processes every image. See [Model Details](/deploy/configuration#model-details).
