import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handler } from '../../src/writer/index.js'
import { SETTING_NAMES } from '../../src/writer/settings.js'

const root = join(import.meta.dirname, '..', '..')
const contract = JSON.parse(
  readFileSync(join(root, 'settings.contract.json'), 'utf8')
)

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : [path]
  })
}

describe('settings.contract.json', () => {
  const entry = contract.functions['lambda/index.handler']

  it('has an entry for the handler the template names, and no other', () => {
    expect(Object.keys(contract.functions)).toEqual(['lambda/index.handler'])
    expect(typeof handler).toBe('function')
  })

  it('lists every setting the code reads, each required and described', () => {
    expect(entry.settings.map((s: { name: string }) => s.name)).toEqual([
      ...SETTING_NAMES
    ])
    for (const setting of entry.settings) {
      expect(setting.required).toBe('always')
      expect(setting.purpose.length).toBeGreaterThan(20)
    }
  })

  it('is the only place settings are read: nothing else touches process.env', () => {
    const readers = sources(join(root, 'src'))
      .filter((file) => /process\.env/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
    expect(readers).toEqual(['src/writer/index.ts'])
  })

  it('names every variable once', () => {
    const names = entry.settings.map((s: { name: string }) => s.name)
    expect(new Set(names).size).toBe(names.length)
  })
})
