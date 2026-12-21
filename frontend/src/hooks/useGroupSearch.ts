import { useMemo, useCallback } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { searchApi } from '@/lib/api'
import { QUERY_KEYS } from '@/lib/queryKeys'
import type {
  GroupSearchResult,
  GroupSearchResponse,
  ImageGroup,
  SearchParams,
  SeedImage,
} from '@/types'

const PAGE_SIZE = 50

/**
 * Transforms a GroupSearchResult (from API) to an ImageGroup (client-side type).
 * Synthesises aggregatedTags from hero + mosaic images (partial coverage).
 */
function toImageGroup(result: GroupSearchResult): ImageGroup {
  const allTags = [result.hero_image, ...result.mosaic_images].flatMap((img) => img.tags ?? [])
  const seen = new Set<string>()
  const aggregatedTags = allTags.filter((t) => {
    const key = `${t.category}:${t.value}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return {
    groupId: result.group_id,
    baseName: result.base_name,
    author: result.author ?? '',
    heroImage: result.hero_image,
    mosaicImages: result.mosaic_images,
    totalScenes: result.total_scenes,
    matchingCount: result.matching_scenes,
    bestScore: result.best_score,
    aggregatedTags,
  }
}

/** A group's identity; an ungrouped image stands alone */
export const groupKey = (g: ImageGroup) =>
  g.groupId !== null ? `g${g.groupId}` : `solo-${g.heroImage.id}`

/**
 * Paged group search for infinite scroll. Groups below `minScore` are dropped client-side;
 * a `minScore` of 0 keeps every group (scores below the floor are negative), as does a
 * null bestScore (no query, so nothing to score).
 */
export function useGroupSearch(
  params: Omit<SearchParams, 'limit' | 'offset'>,
  minScore: number = 0,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => [...QUERY_KEYS.groups, params], [params])

  const query = useInfiniteQuery<GroupSearchResponse>({
    queryKey,
    enabled,
    queryFn: ({ pageParam = 0 }) =>
      searchApi.groups({ ...params, limit: PAGE_SIZE, offset: pageParam as number }),
    initialPageParam: 0,
    // Stop once every group at or above `minScore` is loaded: the rest would be hidden.
    getNextPageParam: (lastPage) => {
      const fetched = (lastPage.offset ?? 0) + PAGE_SIZE
      return fetched < groupsAtOrAbove(lastPage, minScore) ? fetched : undefined
    },
  })

  // Pages are fetched by offset, so groups added (by an import) since the last page shift the
  // next page onto groups already loaded: keep each group once.
  const groups = useMemo(() => {
    const seen = new Set<string>()
    return (
      query.data?.pages
        .flatMap((p) => p.groups)
        .map(toImageGroup)
        .filter((g) => {
          const key = groupKey(g)
          if (seen.has(key)) return false
          seen.add(key)
          return minScore <= 0 || g.bestScore === null || g.bestScore >= minScore
        }) ?? []
    )
  }, [query.data?.pages, minScore])

  const firstPage = query.data?.pages[0]
  const totalGroups = firstPage ? groupsAtOrAbove(firstPage, minScore) : 0

  // Removing (not refetching) drops the loaded pages, so the next fetch restarts at offset 0.
  const reset = useCallback(() => {
    queryClient.removeQueries({ queryKey })
  }, [queryClient, queryKey])

  return {
    ...query,
    groups,
    totalGroups,
    reset,
  }
}

/**
 * The groups at or above `minScore`, loaded or not: every page carries the best score of every
 * group, best first, so they are the first this-many groups. At 0 every group counts.
 */
function groupsAtOrAbove(page: GroupSearchResponse, minScore: number): number {
  return minScore > 0 && page.best_scores
    ? page.best_scores.filter((score) => score >= minScore).length
    : page.total_groups
}

/**
 * Every matching image of the best `count` groups, for Edit all. Groups come best first, so
 * with `count` from useGroupSearch these are the groups at or above the relevance threshold,
 * loaded or not.
 */
export async function fetchGroupImages(
  params: Omit<SearchParams, 'limit' | 'offset'>,
  count: number,
): Promise<SeedImage[]> {
  const response = await searchApi.groups({
    ...params,
    limit: count,
    offset: 0,
    include_all_image_ids: true,
  })
  return response.groups.flatMap((g) =>
    (g.all_image_ids ?? []).map((id) => ({ id, group_id: g.group_id })),
  )
}
