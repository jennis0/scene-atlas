/** "rgb(14, 17, 24)" (a computed colour) as "#0e1118"; null if transparent or unparseable. */
export function cssColorToHex(css: string): string | null {
  const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(css.trim())
  if (!match) return null
  if (match[4] !== undefined && Number(match[4]) < 1) return null
  return `#${match
    .slice(1, 4)
    .map((n) => Number(n).toString(16).padStart(2, '0'))
    .join('')}`
}

/** The loading page's colours beyond background and text, as the tokens (index.css) they
 * come from: so it shows the chosen palette and contrast while the backend restarts. */
const PAGE_TOKENS = {
  surface: '--card',
  border: '--border',
  muted: '--muted-foreground',
  accent: '--primary',
  accentForeground: '--primary-foreground',
  mark: '--mark-page',
} as const

export type WindowColors = { background: string; foreground: string } & Partial<
  Record<keyof typeof PAGE_TOKENS, string>
>

/** The tokens' computed colours, read from one hidden probe element. */
function tokenColors(): Partial<WindowColors> {
  const probe = document.createElement('span')
  probe.hidden = true
  document.body.appendChild(probe)
  try {
    const colors: Partial<WindowColors> = {}
    for (const [name, token] of Object.entries(PAGE_TOKENS)) {
      probe.style.color = `hsl(var(${token}))`
      const hex = cssColorToHex(getComputedStyle(probe).color)
      if (hex) colors[name as keyof typeof PAGE_TOKENS] = hex
    }
    return colors
  } finally {
    probe.remove()
  }
}

/** Desktop only: give the window the page's colours, for its own background, the
 * Windows/Linux title-bar controls and the loading page (design/first-run.md). */
export function reportWindowColors() {
  const api = window.electronAPI
  if (!api?.setWindowColors) return
  const style = getComputedStyle(document.body)
  const background = cssColorToHex(style.backgroundColor)
  const foreground = cssColorToHex(style.color)
  if (background && foreground) {
    void api.setWindowColors({ background, foreground, ...tokenColors() }).catch(() => {})
  }
}
