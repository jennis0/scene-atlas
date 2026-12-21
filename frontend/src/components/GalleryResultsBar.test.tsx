import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { UseGallerySearchReturn } from '@/hooks/useGallerySearch'
import { GalleryResultsBar } from './GalleryResultsBar'

const renderBar = (search: Partial<UseGallerySearchReturn>) =>
  render(
    <GalleryResultsBar
      search={
        {
          filters: [],
          handleFiltersChange: vi.fn(),
          hasActiveSearch: true,
          clearAll: vi.fn(),
          isSearching: false,
          viewMode: 'grouped',
          sortKey: 'relevance:desc',
          handleSortChange: vi.fn(),
          submittedQuery: 'snow',
          minScore: 0,
          setMinScore: vi.fn(),
          ...search,
        } as UseGallerySearchReturn
      }
      displayImageCount={0}
      onOpenMassEdit={vi.fn()}
      tileWidth={240}
      onTileWidthChange={vi.fn()}
    />,
  )

describe('Edit all in the grouped view', () => {
  it('counts the groups at or above the relevance slider', () => {
    renderBar({ totalGroups: 120, showRelevanceSlider: true })
    expect(screen.getByRole('button', { name: 'Edit all (120)' })).toBeEnabled()
    expect(screen.getByText('120 groups')).toBeInTheDocument()
  })

  it('over 500 groups, suggests raising the slider as well as filters', () => {
    renderBar({ totalGroups: 1500, showRelevanceSlider: true })
    const button = screen.getByRole('button', { name: 'Edit all (1500)' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button.title).toMatch(/raise the relevance slider or apply filters/)
  })

  it('without a slider, suggests filters only', () => {
    renderBar({ totalGroups: 600, showRelevanceSlider: false, submittedQuery: '=snow' })
    const button = screen.getByRole('button', { name: 'Edit all (600)' })
    expect(button.title).not.toMatch(/slider/)
  })
})
