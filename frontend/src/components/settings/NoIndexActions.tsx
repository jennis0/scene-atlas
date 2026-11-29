/**
 * Settings → Storage locations: Search data changed to a folder without this library's
 * search data (the `app_data_not_here` refusal). The ways on from there, beside Cancel
 * (design/library-setup.md §6.1).
 */

import { Button } from '@/components/ui/button'

export const NO_INDEX_MESSAGE = "This folder doesn't have this library's search data."

interface Action {
  label: string
  description: string
  onClick: () => void
}

export function NoIndexActions({
  canMove,
  busy,
  onMove,
  onRebuild,
  onNewLibrary,
}: {
  /** Move is offered (not when Imported images sits inside Search data) */
  canMove: boolean
  busy: boolean
  onMove: () => void
  onRebuild: () => void
  onNewLibrary: () => void
}) {
  const actions: Action[] = [
    ...(canMove
      ? [
          {
            label: 'Move here',
            description: 'Moves the current search data here.',
            onClick: onMove,
          },
        ]
      : []),
    {
      label: 'Rebuild here',
      description:
        'Builds new search data from this library. Search and thumbnails are redone, which can take hours for a large library.',
      onClick: onRebuild,
    },
    {
      label: 'New library…',
      description: 'Starts an empty library here. Choose a new Imported images folder for it.',
      onClick: onNewLibrary,
    },
  ]
  return (
    <ul className="space-y-1.5">
      {actions.map((action) => (
        <li key={action.label} className="flex items-baseline gap-2">
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 text-xs"
            onClick={action.onClick}
            disabled={busy}
          >
            {action.label}
          </Button>
          <span className="text-xs text-muted-foreground">{action.description}</span>
        </li>
      ))}
    </ul>
  )
}
