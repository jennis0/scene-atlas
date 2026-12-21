import { describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { GroupSearchResult, Image } from '@/types'
import { fetchGroupImages, useGroupSearch } from './useGroupSearch'

const mockGroups = vi.fn()

vi.mock('@/lib/api', () => ({
  searchApi: { groups: (...args: unknown[]) => mockGroups(...args) },
}))

const group = (id: number, best_score: number | null = null): GroupSearchResult => ({
  group_id: id,
  base_name: `Group ${id}`,
  author: null,
  hero_image: { id: id * 10, tags: [] } as unknown as Image,
  mosaic_images: [],
  total_scenes: 1,
  matching_scenes: 1,
  best_score,
})

const renderGroupSearch = (minScore: number) => {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return renderHook(() => useGroupSearch({}, minScore), { wrapper })
}

describe('useGroupSearch', () => {
  it('keeps each group once when an import shifts the next page onto loaded groups', async () => {
    // Group 3 was imported after page one loaded, pushing group 2 onto page two
    mockGroups.mockImplementation(({ offset }: { offset: number }) =>
      Promise.resolve({
        total_groups: 100,
        limit: 50,
        offset,
        groups: offset === 0 ? [group(1), group(2)] : [group(2), group(4)],
      }),
    )
    const { result } = renderGroupSearch(0)
    await waitFor(() => expect(result.current.groups).toHaveLength(2))

    await act(() => result.current.fetchNextPage())

    await waitFor(() => expect(result.current.groups.map((g) => g.groupId)).toEqual([1, 2, 4]))
  })

  it('keeps groups scored below the floor (negative) unless a threshold is set', async () => {
    const page = { total_groups: 2, limit: 50, offset: 0, groups: [group(1, 0.8), group(2, -0.3)] }
    mockGroups.mockResolvedValue(page)

    const all = renderGroupSearch(0)
    await waitFor(() => expect(all.result.current.groups.map((g) => g.groupId)).toEqual([1, 2]))

    const above = renderGroupSearch(0.5)
    await waitFor(() => expect(above.result.current.groups.map((g) => g.groupId)).toEqual([1]))
  })

  it('counts the groups at or above the threshold, including pages not loaded', async () => {
    // One group loaded; the best scores cover all four ranked groups
    mockGroups.mockResolvedValue({
      total_groups: 4,
      limit: 50,
      offset: 0,
      groups: [group(1, 0.9)],
      best_scores: [0.9, 0.7, 0.4, -0.2],
    })
    const counted = async (minScore: number) => {
      const { result } = renderGroupSearch(minScore)
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      return result.current.totalGroups
    }
    expect(await counted(0.5)).toBe(2)
    expect(await counted(0.7)).toBe(2) // at the threshold counts
    expect(await counted(0)).toBe(4) // 0 shows everything, negative scores too
  })

  it('opens every matching image of the best groups for Edit all', async () => {
    mockGroups.mockResolvedValue({
      total_groups: 4,
      limit: 2,
      offset: 0,
      groups: [
        { ...group(1), all_image_ids: [10, 11] },
        { ...group(2), all_image_ids: [20] },
      ],
    })
    const images = await fetchGroupImages({ query: 'snow' }, 2)
    expect(mockGroups).toHaveBeenLastCalledWith({
      query: 'snow',
      limit: 2,
      offset: 0,
      include_all_image_ids: true,
    })
    expect(images).toEqual([
      { id: 10, group_id: 1 },
      { id: 11, group_id: 1 },
      { id: 20, group_id: 2 },
    ])
  })

  it('stops loading pages once the groups at or above the threshold are loaded', async () => {
    // 51 of 120 groups are at or above 0.5: the second page holds the last of them
    const best_scores = Array.from({ length: 120 }, (_, i) => 1 - i / 100)
    mockGroups.mockImplementation(({ offset }: { offset: number }) =>
      Promise.resolve({
        total_groups: 120,
        limit: 50,
        offset,
        groups: [group(offset + 1, best_scores[offset])],
        best_scores,
      }),
    )
    const { result } = renderGroupSearch(0.5)
    await waitFor(() => expect(result.current.hasNextPage).toBe(true))
    await act(() => result.current.fetchNextPage())
    await waitFor(() => expect(result.current.hasNextPage).toBe(false))
    expect(result.current.totalGroups).toBe(51)
  })
})
