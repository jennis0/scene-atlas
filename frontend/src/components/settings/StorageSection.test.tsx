import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '@/test/renderWithProviders'
import { jobApi } from '@/lib/api'
import { libraryApi, type InspectResult } from '@/lib/api/libraryApi'
import type { BackgroundJob } from '@/types'
import { StorageSection } from './StorageSection'

vi.mock('@/lib/api/libraryApi', () => ({
  libraryApi: {
    status: vi.fn(),
    inspect: vi.fn(),
    moveStatus: vi.fn(),
    startMove: vi.fn(),
    prepareSearchData: vi.fn(),
  },
}))

const DIRS = { appData: 'C:\\data', store: 'C:\\images' }
const inspect = vi.mocked(libraryApi.inspect)

function result(over: Partial<InspectResult> = {}): InspectResult {
  return {
    outcome: 'open',
    message: null,
    linked: null,
    library: null,
    store_has_maps: false,
    ...over,
  }
}

let api: { chooseFolder: ReturnType<typeof vi.fn>; applyLibrary: ReturnType<typeof vi.fn> }

describe('StorageSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(libraryApi.status).mockResolvedValue({ library_id: 'lib', linked: null })
    inspect.mockResolvedValue(result())
    vi.mocked(libraryApi.moveStatus).mockRejectedValue(new Error('404')) // no Move…
    vi.mocked(libraryApi.startMove).mockResolvedValue({ job_id: 'move-1' })
    vi.mocked(libraryApi.prepareSearchData).mockResolvedValue({ job_id: 'job-1' })
    api = {
      chooseFolder: vi.fn().mockResolvedValue(null),
      applyLibrary: vi.fn().mockReturnValue(new Promise(() => {})),
    }
    window.electronAPI = {
      getStorageDirs: vi.fn().mockResolvedValue({ ...DIRS, linked: null, defaults: DIRS }),
      ...api,
    } as unknown as Window['electronAPI']
  })
  afterEach(() => {
    delete window.electronAPI
  })

  it('lists the three folders, with no maps folder yet', async () => {
    renderWithProviders(<StorageSection open />)
    expect(await screen.findByText('C:\\data')).toBeInTheDocument()
    expect(screen.getByText('C:\\images')).toBeInTheDocument()
    expect(screen.getByText('None')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose linked library folder' })).toBeInTheDocument()
    expect(inspect).not.toHaveBeenCalled()
    // Nothing to restart for until a folder changes
    expect(screen.getAllByText('Applies after a restart')).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'Restart to apply' })).not.toBeInTheDocument()
  })

  it('checks a changed folder, then restarts on it', async () => {
    api.chooseFolder.mockResolvedValueOnce('E:\\images')
    const user = userEvent.setup()
    renderWithProviders(<StorageSection open />)
    await screen.findByText('C:\\images')
    await user.click(screen.getByRole('button', { name: 'Change imported images folder' }))

    expect(api.chooseFolder).toHaveBeenCalledWith('store', 'C:\\images')
    expect(screen.getByText(/doesn't move your files/)).toBeInTheDocument()
    const restart = screen.getByRole('button', { name: 'Restart to apply' })
    await waitFor(() => expect(restart).toBeEnabled())
    expect(inspect).toHaveBeenCalledWith({ app_data: 'C:\\data', store: 'E:\\images' })
    await user.click(restart)
    expect(api.applyLibrary).toHaveBeenCalledWith({
      appData: 'C:\\data',
      store: 'E:\\images',
      linked: null,
    })
    expect(screen.getByRole('button', { name: 'Restarting…' })).toBeDisabled()
  })

  it('links a folder without the move warning', async () => {
    api.chooseFolder.mockResolvedValueOnce('D:\\Maps')
    const user = userEvent.setup()
    renderWithProviders(<StorageSection open />)
    await screen.findByText('None')
    await user.click(screen.getByRole('button', { name: 'Choose linked library folder' }))
    await waitFor(() =>
      expect(inspect).toHaveBeenCalledWith({
        app_data: 'C:\\data',
        store: 'C:\\images',
        linked: 'D:\\Maps',
      }),
    )
    expect(screen.queryByText(/doesn't move your files/)).not.toBeInTheDocument()
  })

  it('refuses folders the check rejects', async () => {
    inspect.mockResolvedValue(
      result({ outcome: 'error', message: 'The image folder belongs to a different library.' }),
    )
    api.chooseFolder.mockResolvedValueOnce('E:\\images')
    const user = userEvent.setup()
    renderWithProviders(<StorageSection open />)
    await screen.findByText('C:\\images')
    await user.click(screen.getByRole('button', { name: 'Change imported images folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('belongs to a different library')
    expect(screen.getByRole('button', { name: 'Restart to apply' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  describe('Search data changed to a folder without this library', () => {
    const NO_INDEX = result({
      outcome: 'error',
      message: "This library's search data folder is missing. Choose it, or pick another folder.",
      refusal: 'app_data_not_here',
    })

    beforeEach(() => {
      inspect.mockResolvedValue(NO_INDEX)
      api.chooseFolder.mockResolvedValueOnce('E:\\fresh')
      vi.spyOn(jobApi, 'get').mockResolvedValue(job())
    })

    async function changeSearchData() {
      const user = userEvent.setup()
      renderWithProviders(<StorageSection open />)
      await screen.findByText('C:\\data')
      await user.click(screen.getByRole('button', { name: 'Change search data folder' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        "This folder doesn't have this library's search data.",
      )
      return user
    }

    it('offers Move, Rebuild and New library beside Cancel', async () => {
      vi.mocked(libraryApi.moveStatus).mockResolvedValue(MOVE_STATUS)
      await changeSearchData()
      expect(await screen.findByRole('button', { name: 'Move here' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Rebuild here' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'New library…' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
      expect(screen.queryByText(/doesn't move your files/)).not.toBeInTheDocument()
    })

    it('moves the search data to the folder already chosen', async () => {
      vi.mocked(libraryApi.moveStatus).mockResolvedValue(MOVE_STATUS)
      const user = await changeSearchData()
      await user.click(await screen.findByRole('button', { name: 'Move here' }))
      expect(libraryApi.startMove).toHaveBeenCalledWith({ app_data: 'E:\\fresh' })
      expect(api.chooseFolder).toHaveBeenCalledTimes(1) // no second picker
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    })

    it("doesn't offer Move when Search data can't move alone", async () => {
      vi.mocked(libraryApi.moveStatus).mockResolvedValue({
        ...MOVE_STATUS,
        movable: { app_data: false, store: true },
      })
      await changeSearchData()
      await screen.findByRole('button', { name: 'Rebuild here' })
      expect(screen.queryByRole('button', { name: 'Move here' })).not.toBeInTheDocument()
    })

    it('rebuilds: stages the export, then restarts on the new folder', async () => {
      const user = await changeSearchData()
      await user.click(screen.getByRole('button', { name: 'Rebuild here' }))
      expect(libraryApi.prepareSearchData).toHaveBeenCalledWith({
        app_data: 'E:\\fresh',
        reindex: true,
      })
      await waitFor(() =>
        expect(api.applyLibrary).toHaveBeenCalledWith({
          appData: 'E:\\fresh',
          store: 'C:\\images',
          linked: null,
        }),
      )
    })

    it("shows why the folder couldn't be prepared, and doesn't restart", async () => {
      vi.spyOn(jobApi, 'get').mockResolvedValue(job({ status: 'failed', error: 'Disk full' }))
      const user = await changeSearchData()
      await user.click(screen.getByRole('button', { name: 'Rebuild here' }))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Disk full'))
      expect(api.applyLibrary).not.toHaveBeenCalled()
    })

    it('starts a new library in a new images folder, copying the models first', async () => {
      const user = await changeSearchData()
      inspect.mockResolvedValue(result({ outcome: 'new' }))
      api.chooseFolder.mockResolvedValueOnce('E:\\new images')
      await user.click(screen.getByRole('button', { name: 'New library…' }))
      expect(api.chooseFolder).toHaveBeenLastCalledWith('store', 'C:\\images')
      const create = await screen.findByRole('button', { name: 'Create library' })
      await waitFor(() => expect(create).toBeEnabled())
      await user.click(create)
      expect(libraryApi.prepareSearchData).toHaveBeenCalledWith({
        app_data: 'E:\\fresh',
        reindex: false,
      })
      await waitFor(() =>
        expect(api.applyLibrary).toHaveBeenCalledWith({
          appData: 'E:\\fresh',
          store: 'E:\\new images',
          linked: null,
        }),
      )
    })
  })
})

const MOVE_STATUS = {
  job_id: null,
  copied: null,
  movable: { app_data: true, store: true },
  moved_from: null,
}

function job(over: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    id: 'job-1',
    name: 'Preparing search data folder',
    status: 'completed',
    submitted_at: '',
    started_at: null,
    finished_at: null,
    progress: null,
    progress_pct: null,
    result: null,
    error: null,
    ...over,
  }
}
