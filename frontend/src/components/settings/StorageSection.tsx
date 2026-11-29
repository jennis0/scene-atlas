/**
 * Settings → Storage locations (desktop app): the three library folders. A change is checked
 * like the wizard's (POST /library/inspect), then applied by the desktop app, which restarts
 * the backend in the window (design/library-setup.md §6).
 */

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SettingRow } from '@/components/settings/SettingRow'
import { SettingsSection } from '@/components/settings/SettingsSection'
import type { LibraryDirs, LibraryFolderKind } from '@/electron'
import { useLibraryInspect } from '@/hooks/useLibraryInspect'
import { useLibraryStatus } from '@/hooks/useLibraryStatus'
import { useStorageDirs } from '@/hooks/useStorageDirs'
import type { InspectResult } from '@/lib/api/libraryApi'
import type { RestartPromptProps } from './RestartBadge'
import { useLibraryMove } from '@/hooks/useLibraryMove'
import { usePrepareSearchData } from '@/hooks/usePrepareSearchData'
import { MoveButton, MoveStatus } from './MoveLibrary'
import { NO_INDEX_MESSAGE, NoIndexActions } from './NoIndexActions'
import { UnlinkLibrary } from './UnlinkLibrary'

type Pending = Partial<Record<LibraryFolderKind, string>>

interface StoragePathRowProps {
  label: string
  description: string
  current: string | null | undefined
  pending: string | undefined
  /** Shown when there's no folder */
  empty?: string
  browseLabel?: string
  onBrowse: () => void
  /** Restart onto the pending folders, and whether that's possible yet */
  restart: Omit<RestartPromptProps, 'pending'>
  extra?: React.ReactNode
}

function StoragePathRow({
  label,
  description,
  current,
  pending,
  empty = '—',
  browseLabel = 'Change',
  onBrowse,
  restart,
  extra,
}: StoragePathRowProps) {
  const display = pending ?? current ?? empty
  return (
    <SettingRow
      label={label}
      description={description}
      restart={{ ...restart, pending: pending !== undefined }}
    >
      <div className="flex flex-col items-end gap-1.5">
        <span
          className={`max-w-[10.59rem] truncate text-xs font-mono ${pending ? 'text-primary' : 'text-muted-foreground'}`}
          title={display}
        >
          {display}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onBrowse}
            aria-label={`${browseLabel} ${label.toLowerCase().replace(/ folder$/, '')} folder`}
            className="shrink-0 rounded border border-border/50 px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {browseLabel}
          </button>
          {extra}
        </div>
      </div>
    </SettingRow>
  )
}

/** The folders in use once the pending changes apply; null when nothing is pending */
function proposedDirs(dirs: LibraryDirs | null, pending: Pending): LibraryDirs | null {
  if (!dirs || Object.keys(pending).length === 0) return null
  return {
    appData: pending.appData ?? dirs.appData,
    store: pending.store ?? dirs.store,
    linked: pending.linked ?? dirs.linked,
  }
}

/** What the check says about the proposed folders */
function checkNote(
  checking: boolean,
  result: InspectResult | null,
  currentLibraryId: string | undefined,
): string | null {
  if (checking) return 'Checking the folders…'
  const library = result?.library
  if (library && currentLibraryId !== undefined && library.library_id !== currentLibraryId) {
    return 'Scene Atlas library found.'
  }
  if (result?.store_has_maps) return 'This folder already has images in it.'
  return result?.message ?? null
}

export function StorageSection({ open }: { open: boolean }) {
  const { dirs } = useStorageDirs(open)
  const { data: status } = useLibraryStatus(open)
  const [pending, setPending] = useState<Pending>({})
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)

  const move = useLibraryMove(open)
  const changed = Object.keys(pending).length > 0
  const proposed = proposedDirs(dirs, pending)
  const inspection = useLibraryInspect(proposed)

  const browse = async (kind: LibraryFolderKind) => {
    const current = pending[kind] ?? dirs?.[kind] ?? undefined
    const chosen = await window.electronAPI?.chooseFolder(kind, current)
    if (!chosen) return
    setApplyError(null)
    setPending((p) => {
      const next = { ...p }
      if (dirs && chosen === dirs[kind]) delete next[kind]
      else next[kind] = chosen
      return next
    })
  }

  const apply = async () => {
    const api = window.electronAPI
    if (!api || !proposed) return
    setApplying(true)
    setApplyError(null)
    try {
      const outcome = await api.applyLibrary(proposed)
      if (outcome.error) {
        setApplyError(outcome.error)
        setApplying(false)
      } else if (!outcome.restarted) {
        setPending({})
        setApplying(false)
      }
      // Restarted: the page reloads, so stay busy until it does
    } catch {
      setApplyError("Couldn't change the folders.")
      setApplying(false)
    }
  }

  // A fresh Search data folder gets the models copied (and for a rebuild, the metadata
  // staged) before the restart onto it
  const prepare = usePrepareSearchData(() => void apply())
  const newAppData = pending.appData
  const startsNewLibrary = newAppData !== undefined && inspection.result?.outcome === 'new'
  // Only Search data changed, to a folder without this library's search data
  const noIndex =
    newAppData !== undefined &&
    Object.keys(pending).length === 1 &&
    inspection.result?.refusal === 'app_data_not_here'

  const cancel = () => {
    setPending({})
    setApplyError(null)
    prepare.clearError()
  }

  const restartOnto = () => {
    if (startsNewLibrary) void prepare.start(newAppData, false)
    else void apply()
  }

  // Every changed row's badge restarts onto all the pending folders, once they've been checked
  const restart = {
    onRestart: restartOnto,
    disabled: !inspection.result || !!inspection.refusal || prepare.preparing,
    restarting: applying || prepare.preparing,
  }

  const noIndexActions = noIndex && (
    <NoIndexActions
      canMove={move.available && move.movable.app_data}
      busy={applying || prepare.preparing || move.start.isPending || move.job.isRunning}
      onMove={() =>
        move.start.mutate(
          { kind: 'appData', to: newAppData },
          { onSuccess: (started) => started && setPending({}) },
        )
      }
      onRebuild={() => void prepare.start(newAppData, true)}
      onNewLibrary={() => void browse('store')}
    />
  )

  return (
    <SettingsSection title="Storage locations">
      <StoragePathRow
        label="Search data"
        description="Stores metadata and thumbnails. Best on a fast drive."
        current={dirs?.appData}
        pending={pending.appData}
        onBrowse={() => void browse('appData')}
        restart={restart}
        extra={!changed && <MoveButton kind="appData" move={move} />}
      />
      <StoragePathRow
        label="Imported images"
        description="Stores full resolution images. It can be stored on any large drive."
        current={dirs?.store}
        pending={pending.store}
        onBrowse={() => void browse('store')}
        restart={restart}
        extra={!changed && <MoveButton kind="store" move={move} />}
      />
      <StoragePathRow
        label="Linked library"
        description="A folder of images you already have, read where it is."
        current={dirs?.linked}
        pending={pending.linked}
        empty="None"
        browseLabel={dirs?.linked ? 'Change' : 'Choose'}
        onBrowse={() => void browse('linked')}
        restart={restart}
        extra={dirs?.linked && status?.linked && <UnlinkLibrary linked={status.linked} />}
      />

      <MoveStatus move={move} />

      {changed && (
        <PendingChange
          pending={pending}
          inspection={inspection}
          currentLibraryId={status?.library_id}
          busy={applying || prepare.preparing}
          progress={prepare.progress ?? (prepare.preparing ? 'Preparing the folder…' : null)}
          applyError={applyError ?? prepare.error}
          noIndexActions={noIndexActions}
          onCreate={startsNewLibrary && pending.store !== undefined ? restartOnto : null}
          onCancel={cancel}
        />
      )}
    </SettingsSection>
  )
}

/** The pending folder change: what the check found, and cancel. The changed rows' badges
 * restart to apply it. */
function PendingChange({
  pending,
  inspection: { state: inspect, result, refusal: inspectRefusal },
  currentLibraryId,
  busy,
  progress,
  applyError,
  noIndexActions,
  onCreate,
  onCancel,
}: {
  pending: Pending
  inspection: ReturnType<typeof useLibraryInspect>
  currentLibraryId: string | undefined
  /** Applying, or preparing the new Search data folder first */
  busy: boolean
  /** The preparation's progress */
  progress: string | null
  applyError: string | null
  /** The ways on when the new Search data folder has no index (NoIndexActions) */
  noIndexActions: React.ReactNode
  /** Restart onto a new library, when the folders make one */
  onCreate: (() => void) | null
  onCancel: () => void
}) {
  const movesFiles = pending.appData !== undefined || pending.store !== undefined
  const refusal =
    applyError ??
    (noIndexActions ? NO_INDEX_MESSAGE : inspectRefusal) ??
    (inspect.status === 'failed' ? "Couldn't check these folders." : null)
  const note = noIndexActions
    ? null
    : checkNote(inspect.status === 'checking', result, currentLibraryId)

  return (
    <div className="space-y-2 rounded border border-warning/30 bg-warning/5 p-3">
      {movesFiles && !noIndexActions && (
        <p className="text-xs text-muted-foreground">
          Changing a folder doesn&apos;t move your files: it opens the library in the folder you
          chose. To take the library with you, cancel and use Move… instead.
        </p>
      )}
      {note && (
        <p role="status" className="text-xs text-muted-foreground">
          {note}
        </p>
      )}
      {refusal && (
        <p role="alert" className="text-xs text-destructive">
          {refusal}
        </p>
      )}
      {noIndexActions}
      {busy && progress && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {progress}
        </p>
      )}
      <div className="flex gap-2">
        {onCreate && (
          <Button size="sm" className="h-7 text-xs" onClick={onCreate} disabled={busy}>
            Create library
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}
