/**
 * UI colours come from the palette tokens (index.css), so every palette and contrast
 * setting applies to them. Fixed colours are allowed only where the palette mustn't apply:
 * user-chosen colours, and black/white over images (scrims, viewer controls, grid lines).
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '..')

/** Files whose fixed colours are the point: the user picks them */
const USER_COLOURS = new Set(['components/import/tagColors.ts', 'lib/colorPalette.ts'])

/** Tailwind's built-in hues; black and white are left out (scrims over images) */
const TAILWIND_HUE =
  /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|decoration|caret|accent|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/
/** A literal colour other than black or white */
const LITERAL = /#[0-9a-f]{3,8}\b|rgba?\((?!\s*(?:0[ ,]+0[ ,]+0|255[ ,]+255[ ,]+255)\b)/i

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'test' ? [] : sourceFiles(full)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : []
  })
}

function withoutComments(source: string): string {
  // Keeps the line breaks, so offenders report their real line numbers
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''))
    .replace(/^[ \t]*\/\/.*$/gm, '')
}

describe('palette colours', () => {
  const files = sourceFiles(SRC)
    .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    .filter((file) => !USER_COLOURS.has(file))

  it('finds the source files', () => {
    expect(files.length).toBeGreaterThan(50)
  })

  it('uses no fixed colours outside the palette tokens', () => {
    const offenders = files.flatMap((file) =>
      withoutComments(readFileSync(path.join(SRC, file), 'utf8'))
        .split('\n')
        .flatMap((line, i) =>
          TAILWIND_HUE.test(line) || LITERAL.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [],
        ),
    )
    expect(offenders).toEqual([])
  })
})
