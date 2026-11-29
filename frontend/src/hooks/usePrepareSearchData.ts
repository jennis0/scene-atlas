/** Get a fresh Search data folder ready before Settings switches to it (desktop app;
 * design/library-setup.md §6.1): the backend copies the models across and, to rebuild the
 * index there, stages this library's metadata. *onReady* then applies the folders. */

import { useEffect, useRef, useState } from 'react'
import { libraryApi } from '@/lib/api/libraryApi'
import { getApiErrorMessage } from '@/lib/getErrorMessage'
import { useJobPolling } from '@/hooks/useJobPolling'

export function usePrepareSearchData(onReady: () => void) {
  const job = useJobPolling()
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = useRef(onReady)
  useEffect(() => {
    ready.current = onReady
  })

  const { isComplete, isFailed, error: jobError, reset } = job
  useEffect(() => {
    if (!preparing) return
    if (isComplete) {
      setPreparing(false)
      reset()
      ready.current()
    } else if (isFailed) {
      setPreparing(false)
      setError(jobError ?? "Couldn't prepare the folder.")
      reset()
    }
  }, [preparing, isComplete, isFailed, jobError, reset])

  const start = async (appData: string, reindex: boolean) => {
    setError(null)
    setPreparing(true)
    try {
      const { job_id } = await libraryApi.prepareSearchData({ app_data: appData, reindex })
      job.track(job_id)
    } catch (err) {
      setPreparing(false)
      setError(getApiErrorMessage(err, "Couldn't prepare the folder."))
    }
  }

  return {
    start,
    preparing,
    progress: preparing ? job.progress : null,
    error,
    clearError: () => setError(null),
  }
}
