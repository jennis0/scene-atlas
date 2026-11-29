import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  IpcMainInvokeEvent,
  nativeTheme,
  session,
  shell,
} from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { ChildProcess } from 'child_process'
import { makeAppToken, TOKEN_HEADER } from './appToken'
import { portWasTaken } from './backendExit'
import { findFreePort, spawnSidecar } from './sidecar'
import {
  getDefaultDirs,
  loadConfig,
  saveConfig,
  setAsideUnusableConfig,
  updateConfig,
} from './config'
import {
  firstLaunchConfig,
  libraryDirsOf,
  revertMove,
  withChosenLibrary,
  withDefaultLibrary,
  withMove,
  withoutMove,
  type AppConfig,
} from './appConfig'
import {
  isDisplayPref,
  loadingPageQuery,
  sameWindowColors,
  sanitizeWindowColors,
  themeSourceFor,
  THEME_PREF_KEY,
  withDisplayPref,
} from './displayPrefs'
import {
  dirsChanged,
  isFolderKind,
  isMissingOrEmpty,
  parseLibraryDirs,
  provisionalDirsToDelete,
  removeProvisionalDirs,
  unavailableLinkedError,
  type LibraryDirs,
} from './libraryDirs'
import { isAbsolutePath, prepareStorageDirs } from './storageDirs'
import { pickExportFile, pickExportFolder, pickImportPaths, pickLibraryFolder } from './pickers'
import { showDownloadProgress } from './downloads'
import { Updater } from './updater'
import { parseUpdateChoice, type UpdateState } from './updatePolicy'
import {
  frameOptions,
  mainWindowPlacement,
  rememberWindowState,
  removeMenu,
  setMacMenu,
  setTitleBarColors,
} from './windowFrame'

const isDev = !app.isPackaged
const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const DEV_SERVER_URL = 'http://localhost:5173'
// A stable port keeps the UI's origin, and so its localStorage, the same across launches.
const PREFERRED_PORT = 47816
const MAX_LOG_BYTES = 5 * 1024 * 1024
// How long quitting waits for the backend's graceful shutdown. An idle backend takes
// about a second; an import batch is cut short after this and recovered next start.
const QUIT_GRACE_MS = 15_000
// The backend's exit code when its library check refused the folders (pyinstaller/entry.py)
const LIBRARY_REFUSED = 4
// Finishing a library move failed (backend/pyinstaller/entry.py MOVE_FAILED)
const MOVE_FAILED = 5

let mainWindow: BrowserWindow | null = null
let sidecarProcess: ChildProcess | null = null
// The folders the backend runs on (in dev, the config's: the developer runs the backend).
let currentDirs: LibraryDirs | null = null
// The running restartBackend(): nothing else may start a backend until it settles.
let restarting: Promise<void> | null = null
let updater: Updater | null = null

// The packaged UI is served by the sidecar, so its origin is the backend's.
let backendOrigin: string | null = null
// Kept so the loading page can be re-sent the error after a reload.
let backendError: string | null = null
// The failure is about the folders (refused by the library check, or unusable), so the
// loading page also offers to choose them again (design/library-setup.md §3.3).
let backendErrorIsFolders = false
// The refusal was that the app data isn't there: the loading page offers to rebuild
// it from a metadata export (design/export-backup-move.md §8.5)
let backendErrorCanRebuild = false

// The installer's shortcuts carry electron-builder's appId as their AppUserModelID; the
// process must match, or Windows shows a pinned shortcut and the running app as two
// taskbar icons.
if (isWindows) app.setAppUserModelId('com.sceneatlas.app')

// Two instances would run two backends against one SQLite/LanceDB store.
const hasInstanceLock = app.requestSingleInstanceLock()
if (!hasInstanceLock) {
  app.quit()
}

const LOADING_PAGE = path.join(__dirname, '..', 'loading.html')

/** Show the loading page, in the UI's last colours. */
function loadLoadingPage(win: BrowserWindow): Promise<void> {
  const query = loadingPageQuery(loadConfig()?.windowColors, nativeTheme.shouldUseDarkColors)
  return win.loadFile(LOADING_PAGE, { query })
}

/** True for pages that belong to the app: local pages, plus the dev server or the sidecar. */
function isAppUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') return true
    if (isDev) return parsed.origin === new URL(DEV_SERVER_URL).origin
    return parsed.origin === backendOrigin
  } catch {
    return false
  }
}

function openExternalSafe(url: string): void {
  try {
    const { protocol } = new URL(url)
    if (protocol === 'http:' || protocol === 'https:') void shell.openExternal(url)
  } catch {
    // Unparseable URL: ignore.
  }
}

/** Keep the window on the app origin; hand web links to the system browser. */
function hardenWindow(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openExternalSafe(url)
  })
  if (isDev) {
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'F12' || (input.control && input.shift && input.key === 'I')) {
        win.webContents.toggleDevTools()
      }
    })
  }
}

// IPC

function assertTrusted(event: { senderFrame?: Electron.WebFrameMain | null }): void {
  const url = event.senderFrame?.url
  if (!url || !isAppUrl(url)) {
    throw new Error(`Rejected IPC from untrusted origin: ${url ?? '<unknown>'}`)
  }
}

function handleTrusted(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrusted(event)
    return listener(event, ...args)
  })
}

// What the UI needs before its first paint, so synchronous on purpose (once per page load):
// - display choices (design/first-run.md): the UI keeps them in the config as well as its
//   localStorage, which is tied to the backend's port;
// - libraryChosen (design/library-setup.md §2.2): the wizard resumes after its library step.
ipcMain.on('prefs:get-sync', (event) => {
  try {
    assertTrusted(event)
    const config = loadConfig()
    event.returnValue = {
      displayPrefs: config?.displayPrefs ?? {},
      libraryChosen: config?.libraryChosen ?? false,
    }
  } catch {
    event.returnValue = { displayPrefs: {}, libraryChosen: false }
  }
})

handleTrusted('prefs:set', (_event, key, value) => {
  const config = loadConfig()
  if (!config || typeof value !== 'string' || !isDisplayPref(key, value)) return
  const prefs = config.displayPrefs ?? {}
  if (prefs[key] === value) return
  updateConfig({ displayPrefs: withDisplayPref(prefs, key, value) })
  if (key === THEME_PREF_KEY) nativeTheme.themeSource = themeSourceFor({ [key]: value })
})

// The UI reports its colours whenever its theme changes, so the window background and the
// Windows/Linux title-bar controls match it, now and at the next launch.
handleTrusted('window:set-colors', (event, raw) => {
  const colors = sanitizeWindowColors(raw)
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!colors || !win) return
  setTitleBarColors(win, colors.background, colors.foreground)
  if (!sameWindowColors(loadConfig()?.windowColors, colors)) updateConfig({ windowColors: colors })
})

handleTrusted('imports:choose-folders', (event) => pickImportPaths(event.sender, 'folders'))
handleTrusted('imports:choose-files', (event) => pickImportPaths(event.sender, 'files'))
handleTrusted('export:choose-file', (event, defaultName) =>
  pickExportFile(
    event.sender,
    typeof defaultName === 'string' && /^[\w .-]{1,200}$/.test(defaultName)
      ? defaultName
      : 'scene-atlas-metadata.jsonl.gz',
  ),
)
handleTrusted('export:choose-folder', (event) => pickExportFolder(event.sender))

// The library's folders (design/library-setup.md): the setup wizard's library step and
// Settings choose them; the backend checks them (POST /library/inspect) before they're applied.

handleTrusted('library:get-dirs', () => {
  const defaults = getDefaultDirs()
  const dirs = currentDirs ?? { ...defaults, linked: null }
  return { ...dirs, defaults }
})

handleTrusted('library:choose-folder', (event, kind, current) => {
  if (!isFolderKind(kind)) throw new Error('Invalid folder kind')
  const start = isAbsolutePath(current) ? current : (currentDirs?.[kind] ?? undefined)
  return pickLibraryFolder(event.sender, kind, start)
})

// Resolves only when the folders are rejected or nothing changed. Otherwise the backend
// restarts on the new folders in this window, which then loads the UI afresh.
handleTrusted('library:apply', (_event, raw) => {
  // A second click while the window is already restarting.
  if (restarting) return new Promise(() => {})
  const parsed = parseLibraryDirs(raw)
  if ('error' in parsed) return { error: parsed.error, restarted: false }
  const next = parsed.dirs
  const config = loadConfig()
  if (!config) return { error: "Couldn't read the app's settings file.", restarted: false }

  // The backend refuses to start unless both roots already exist. The linked folder is
  // never created or written: it may be offline, and the backend reports that.
  const dirError = unavailableLinkedError(next) ?? prepareStorageDirs(next.appData, next.store)
  if (dirError) return { error: dirError, restarted: false }

  const current = currentDirs ?? libraryDirsOf(config)
  const changed = dirsChanged(current, next)
  const replaced =
    config.provisional && changed ? provisionalDirsToDelete(current, next, getDefaultDirs()) : []
  saveConfig(withChosenLibrary(config, next))
  if (!changed) return { error: null, restarted: false }

  if (isDev) {
    // No sidecar to restart: the developer's backend keeps its own folders.
    currentDirs = next
    console.warn(
      '[electron] Library folders saved to the config; the dev backend ignores them. ' +
        'Restart it with SCENE_ATLAS_DATA_DIR, SCENE_ATLAS_IMAGES_DIR and SCENE_ATLAS_LINKED_LIBRARY_DIR to use them.',
    )
    return { error: null, restarted: false }
  }

  restartBackend(next, replaced)
  return new Promise(() => {})
})

/** *target* holds the backend's finished copy of *source* (its scene-atlas-move.json). */
function isCopyOf(target: string, source: string): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(target, 'scene-atlas-move.json'), 'utf8'))
    return record?.from === source && record?.state === 'copied'
  } catch {
    return false
  }
}

// Move library (design/export-backup-move.md §10): the backend has copied the folders
// (POST /library/move); restart on them, finishing the move first. Resolves only when it
// can't (dev, or nothing to move); otherwise the page is replaced.
handleTrusted('library:apply-move', (_event, raw) => {
  if (restarting) return new Promise(() => {})
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const moved = {
    ...(isAbsolutePath(value.app_data) ? { appData: value.app_data } : {}),
    ...(isAbsolutePath(value.store) ? { store: value.store } : {}),
  }
  const config = loadConfig()
  if (!config) return { error: "Couldn't read the app's settings file.", restarted: false }
  if (!moved.appData && !moved.store) return { error: 'Nothing to move.', restarted: false }
  // Only to a folder the backend's copy filled from the folder in use: the finish makes
  // it hold what that folder does, deleting anything else
  const from = { appData: config.appDataDir, store: config.imageLibraryDir }
  for (const kind of ['appData', 'store'] as const) {
    const target = moved[kind]
    if (target && !isCopyOf(target, from[kind])) {
      return { error: `${target} isn't a finished copy of the library.`, restarted: false }
    }
  }
  if (isDev) {
    return {
      error:
        'In development, restart the backend yourself with the new folders, after finishing ' +
        'the copy by hand.',
      restarted: false,
    }
  }
  const next = withMove(config, moved)
  saveConfig(next)
  restartBackend(libraryDirsOf(next))
  return new Promise(() => {})
})

// Settings that apply only on a restart: the same in-window restart, on the folders in use.
// Resolves false in dev, where there's no sidecar to restart; otherwise never (the page is
// replaced).
handleTrusted('app:restart-backend', () => {
  if (isDev || !currentDirs) return false
  if (!restarting) restartBackend(currentDirs)
  return new Promise(() => {})
})

// Updates (design/electron.md#updates)

handleTrusted('updates:get-state', () => updater?.getState() ?? null)
handleTrusted('updates:check', () => updater?.check() ?? null)
handleTrusted('updates:set-choice', (_event, raw) => {
  const choice = parseUpdateChoice(raw)
  if (!choice || !updater) return updater?.getState() ?? null
  updateConfig({ updateChoice: choice })
  return updater.setChoice(choice)
})
handleTrusted('updates:download', () => updater?.download() ?? null)
// Doesn't resolve when the installer starts: the app quits.
handleTrusted('updates:install', () => updater?.install())
handleTrusted('updates:open-download', () => updater?.openDownload())

function broadcastUpdateState(state: UpdateState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('updates:state', state)
  }
}

function startUpdater(): void {
  const logPath = path.join(app.getPath('userData'), 'updater.log')
  rotateLog(logPath)
  updater = new Updater({
    choice: loadConfig()?.updateChoice ?? null,
    logPath,
    stopBackend: () => stopSidecar(QUIT_GRACE_MS),
    onChange: broadcastUpdateState,
  })
  updater.start()
}

// Windows

function createMainWindow(): BrowserWindow {
  const placement = mainWindowPlacement()
  const win = new BrowserWindow({
    ...placement.bounds,
    ...frameOptions(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  if (placement.maximized) win.maximize()

  hardenWindow(win)
  removeMenu(win)
  rememberWindowState(win)

  win.webContents.on('did-finish-load', () => {
    if (backendError !== null) sendBackendError(win)
  })

  if (isDev) {
    win.loadURL(DEV_SERVER_URL)
    win.webContents.openDevTools()
  } else {
    // Shown until the sidecar is up; then the window navigates to the UI it serves.
    void loadLoadingPage(win)
  }

  win.on('closed', () => {
    mainWindow = null
  })
  return win
}

async function waitForHealth(origin: string, token: string, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const headers = { [TOKEN_HEADER]: token }
      if ((await fetch(`${origin}/health`, { headers })).ok) return true
    } catch {
      // Not accepting connections yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

/**
 * Give the window's requests to *origin*, and only to it, the backend's launch token
 * (design/security.md §6d): page loads, fetches, images and downloads alike. Added by
 * Electron as the requests leave, so the page's scripts never see it and nothing is
 * stored. A session has one such listener: this replaces the last backend's.
 */
function sendTokenTo(origin: string, token: string): void {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    let sameOrigin = false
    try {
      sameOrigin = new URL(details.url).origin === origin
    } catch {
      // Not a URL with an origin
    }
    callback({
      requestHeaders: sameOrigin
        ? { ...details.requestHeaders, [TOKEN_HEADER]: token }
        : details.requestHeaders,
    })
  })
}

async function showBackendUi(port: number, child: ChildProcess, token: string): Promise<void> {
  const origin = `http://127.0.0.1:${port}`
  const healthy = await waitForHealth(origin, token)
  // It exited or was replaced meanwhile, and whatever did that has reported it.
  if (child !== sidecarProcess) return
  if (!healthy) {
    signalBackendError(`The backend did not respond on ${origin}.`)
    return
  }
  backendOrigin = origin
  sendTokenTo(origin, token)
  await mainWindow?.loadURL(`${origin}/`)
}

function signalBackendError(message: string, aboutFolders = false, canRebuild = false): void {
  backendError = message
  backendErrorIsFolders = aboutFolders
  backendErrorCanRebuild = canRebuild
  const win = mainWindow
  if (!win) return
  // A crash after startup leaves the UI on a dead origin; go back to the loading page,
  // which receives the error on did-finish-load.
  if (win.webContents.getURL().startsWith('file:')) sendBackendError(win)
  else void loadLoadingPage(win)
}

/** The loading page offers Choose folders… (design/library-setup.md §3.3). */
function canChooseFoldersAgain(): boolean {
  // Choosing folders again means the defaults, so it can't help when those were refused.
  const defaults = { ...getDefaultDirs(), linked: null }
  return (
    backendError !== null &&
    backendErrorIsFolders &&
    currentDirs !== null &&
    dirsChanged(currentDirs, defaults)
  )
}

function sendBackendError(win: BrowserWindow): void {
  const chooseFolders = canChooseFoldersAgain()
  win.webContents.send('backend-error', backendError, {
    chooseFolders,
    retry: !isDev,
    rebuild: backendErrorCanRebuild && !isDev,
  })
}

// Backend sidecar

function rotateLog(logPath: string): void {
  try {
    if (fs.statSync(logPath).size > MAX_LOG_BYTES) {
      fs.renameSync(logPath, `${logPath}.1`)
    }
  } catch {
    // No log yet, or rotation failed: keep appending to the current file.
  }
}

function launchApp(dirs: LibraryDirs): void {
  mainWindow = createMainWindow()
  void startBackend(dirs)
}

/**
 * Start the sidecar on *dirs*; the main window shows its UI once it is ready. With
 * *anyPort*, on whatever port the OS gives rather than the usual one (that one was taken).
 */
async function startBackend(dirs: LibraryDirs, anyPort = false): Promise<void> {
  currentDirs = dirs
  backendOrigin = null
  backendError = null
  backendErrorIsFolders = false

  // Dev: the developer runs the backend themselves; Vite proxies /api to it.
  if (isDev) return

  const { appData: appDataDir, store: imageLibraryDir, linked: linkedLibraryDir } = dirs
  // A config-loaded start can point at a drive that is no longer mounted.
  const dirError = unavailableLinkedError(dirs) ?? prepareStorageDirs(appDataDir, imageLibraryDir)
  if (dirError) {
    signalBackendError(dirError, true)
    return
  }

  let port: number
  try {
    port = await findFreePort(anyPort ? undefined : PREFERRED_PORT)
  } catch (err) {
    console.error('Failed to find a free port:', err)
    signalBackendError('Could not find a free port')
    return
  }
  // Closed meanwhile (macOS keeps running): nothing would stop this backend.
  if (!mainWindow) return

  // Sidecar output goes to a log file to help diagnose startup crashes.
  const logPath = path.join(app.getPath('userData'), 'backend.log')
  rotateLog(logPath)
  const logStream = fs.createWriteStream(logPath, { flags: 'a' })
  const writeLog = (text: string) => {
    if (!logStream.writableEnded) logStream.write(text)
  }
  const closeLog = () => {
    if (!logStream.writableEnded) logStream.end()
  }
  writeLog(`\n--- Scene Atlas started ${new Date().toISOString()} ---\n`)
  const folders = `appData=${appDataDir} imageLibrary=${imageLibraryDir} linked=${linkedLibraryDir ?? '-'}`
  writeLog(`port=${port} ${folders}\n`)
  console.log(`[electron] Spawning backend on port ${port}, ${folders}`)
  console.log(`[electron] Sidecar log: ${logPath}`)

  // Recent output lines are shown in the error screen.
  const recentLines: string[] = []
  const logLine = (line: string) => {
    console.log(line)
    writeLog(line + '\n')
    recentLines.push(line)
    if (recentLines.length > 50) recentLines.shift()
  }

  let ready = false
  // A new one for each backend: one that has stopped (and its port, which anything may
  // take next) is never trusted with the next one's
  const token = makeAppToken()
  const moveFrom = loadConfig()?.pendingMove
  if (moveFrom) logLine(`[electron] Finishing the library move from ${JSON.stringify(moveFrom)}`)
  const child = spawnSidecar({
    port,
    token,
    appDataDir,
    imageLibraryDir,
    linkedLibraryDir,
    moveFrom,
    onReady: (readyPort) => {
      ready = true
      if (moveFrom) {
        // Finished: the backend only reports ready once the move is in place
        const config = loadConfig()
        if (config?.pendingMove) saveConfig(withoutMove(config))
      }
      console.log(`[electron] Backend ready on port ${readyPort}`)
      showBackendUi(readyPort, child, token).catch((err: unknown) => {
        if (child === sidecarProcess) signalBackendError(`Could not open the app: ${String(err)}`)
      })
    },
    onLog: logLine,
    onError: (message) => {
      // 'exit' may or may not follow a spawn error; detach so it doesn't overwrite this message.
      if (sidecarProcess === child) sidecarProcess = null
      closeLog()
      signalBackendError(`Could not start the backend: ${message}\n\nFull log: ${logPath}`)
    },
  })

  sidecarProcess = child

  child.on('exit', (code, signal) => {
    writeLog(`--- exited code=${code} signal=${signal} ---\n`)
    closeLog()
    // stopSidecar() clears sidecarProcess first, so an intentional stop is not reported.
    if (child !== sidecarProcess) return
    sidecarProcess = null
    // Before ready, any exit is a startup failure (even code 0). After ready, only a
    // non-zero code is a crash.
    if (ready && (code === 0 || code === null)) return
    if (!ready && !anyPort && portWasTaken(code, recentLines)) {
      // Taken between findFreePort and the backend binding it: once, on another port.
      // A pending move is still pending, and finishing it again is safe.
      console.log(`[electron] Port ${port} was taken as the backend started; trying another`)
      void startBackend(dirs, true)
      return
    }
    const tail = recentLines.slice(-10).join('\n')
    const config = loadConfig()
    if (!ready && config?.pendingMove) {
      // A start on a move's new folders failed (finishing it, or opening them): back to
      // the folders it moved from, which aren't changed until the new ones have opened
      const back = revertMove(config)
      saveConfig(back)
      void dialog.showMessageBox({
        type: 'error',
        message:
          code === MOVE_FAILED
            ? "Scene Atlas couldn't finish moving the library"
            : "Scene Atlas couldn't open the library in its new folder",
        detail:
          "It's using the folders it was in before, which are as they were. The copy in " +
          'the new folder is kept: move again from Settings to carry on, or delete it.' +
          `\n\n${tail}\n\nFull log: ${logPath}`,
      })
      restartBackend(libraryDirsOf(back))
      return
    }
    const what = ready ? 'Backend crashed' : 'Backend exited during startup'
    signalBackendError(
      `${what} (exit code ${code ?? signal}).\n\nLast output:\n${tail}\n\nFull log: ${logPath}`,
      !ready && code === LIBRARY_REFUSED,
      !ready && recentLines.some((l) => l.includes('SCENE_ATLAS_REFUSAL=app_data_not_here')),
    )
  })
}

/**
 * Ask the sidecar to shut down; resolves when it exits or after timeoutMs. Past the
 * timeout it is killed on Windows (where kill() terminates outright, so it is only the
 * fallback) or, with *force*, everywhere, and waited for a little longer.
 */
function stopSidecar(timeoutMs = 5000, force = false): Promise<void> {
  const child = sidecarProcess
  sidecarProcess = null
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  console.log('[electron] Stopping backend sidecar')
  return new Promise((resolve) => {
    let killTimer: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      if (!(isWindows || force) || child.exitCode !== null) {
        resolve()
        return
      }
      child.kill('SIGKILL')
      killTimer = setTimeout(resolve, 2000)
    }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      resolve()
    })
    // Closing stdin makes the sidecar's watchdog shut down gracefully on every platform.
    child.stdin?.end()
    if (!isWindows) child.kill('SIGTERM')
  })
}

// The loading page's actions after a startup failure (design/library-setup.md §3.3).
// Each acts only while the page offers it.

handleTrusted('startup:retry', () => {
  if (restarting || !currentDirs || isDev || backendError === null) return
  restartBackend(currentDirs)
})

// The app data is gone (§8.5): pick a metadata export, stage it where the backend builds
// from at startup, and start again on the same folders.
handleTrusted('startup:rebuild-from-export', async (event) => {
  if (restarting || !currentDirs || isDev || !backendErrorCanRebuild) return
  const picked = await pickImportPaths(event.sender, 'export')
  if (!picked[0]) return
  const dirs = currentDirs
  const staged = path.join(dirs.appData, 'rebuild', 'staged.jsonl')
  await fs.promises.mkdir(path.dirname(staged), { recursive: true })
  await fs.promises.copyFile(picked[0], staged)
  restartBackend(dirs)
})

// Back to the default folders, with the setup wizard's library step to choose the real
// ones. The refused folders are left exactly as they are.
handleTrusted('startup:choose-folders', () => {
  const config = loadConfig()
  if (restarting || !config || isDev || !canChooseFoldersAgain()) return
  const next = onDefaultFolders(config)
  saveConfig(next)
  restartBackend(libraryDirsOf(next))
})

/**
 * Swap the backend for one on *dirs* without closing the window (design/library-setup.md
 * §2.2): the loading page while the old backend stops and the new one starts, then the UI
 * it serves. *replacedProvisional* are first-launch folders the new ones replace.
 */
function restartBackend(dirs: LibraryDirs, replacedProvisional: string[] = []): void {
  restarting = (async () => {
    const win = mainWindow
    backendError = null
    if (win) await loadLoadingPage(win).catch(() => {})
    backendOrigin = null
    // Forced past the grace period: the new backend may need the same folders' locks.
    await stopSidecar(QUIT_GRACE_MS, true)
    await removeProvisionalDirs(replacedProvisional, getDefaultDirs())
    // Closed meanwhile (macOS keeps running): activate starts the next window's backend.
    if (win && mainWindow === win) await startBackend(dirs)
  })()
    .catch((err: unknown) => signalBackendError(`Could not restart the backend: ${String(err)}`))
    .finally(() => {
      restarting = null
    })
}

// Lifecycle

/** *config* (or, on a first launch, a new one) on the default folders, not yet chosen. */
function onDefaultFolders(config: AppConfig | null): AppConfig {
  const defaults = getDefaultDirs()
  const empty = isMissingOrEmpty(defaults.appData) && isMissingOrEmpty(defaults.store)
  return config ? withDefaultLibrary(config, defaults, empty) : firstLaunchConfig(defaults, empty)
}

function start(): void {
  let config = loadConfig()
  if (!config) {
    // First launch: a library on the default folders, so the backend (and the setup
    // wizard it serves) can start. The wizard's library step can replace them.
    const aside = setAsideUnusableConfig()
    if (aside) console.warn(`[electron] Config couldn't be read; moved to ${aside}`)
    config = onDefaultFolders(null)
    saveConfig(config)
  }
  // Every window, including the loading page, follows the UI's theme choice
  nativeTheme.themeSource = themeSourceFor(config.displayPrefs ?? {})
  launchApp(libraryDirsOf(config))
}

app.on('second-instance', () => {
  const win = mainWindow
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

app.whenReady().then(() => {
  if (!hasInstanceLock) return
  showDownloadProgress(session.defaultSession, () => mainWindow)
  setMacMenu()
  startUpdater()
  start()
})

app.on('window-all-closed', () => {
  // macOS keeps the app in the dock without a backend; activate starts a new one.
  if (isMac) void stopSidecar()
  else app.quit()
})

app.on('activate', () => {
  if (!hasInstanceLock) return
  // After a restart whose window was closed: its old backend may still hold the folders.
  void Promise.resolve(restarting).then(() => {
    if (BrowserWindow.getAllWindows().length === 0) start()
  })
})

// Hold the quit until the backend has shut down. On Windows this is what makes the stop
// graceful at all: libuv puts spawned children in a kill-on-close job object, so the
// sidecar is terminated the moment this process exits, mid-shutdown if still running.
let quitting = false
app.on('will-quit', (event) => {
  if (quitting || !sidecarProcess) return
  event.preventDefault()
  quitting = true
  void stopSidecar(QUIT_GRACE_MS).finally(() => app.quit())
})
