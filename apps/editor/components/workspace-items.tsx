'use client'

import { type AssetInput, resolveArtifactUrl, usePascalI18n } from '@pascal-app/core'
import { activateCatalogItem, ItemsPanel } from '@pascal-app/editor'
import { LoaderCircle, Plus, RefreshCw, Trash2, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PreparedItem } from '@/lib/import-item'
import { ModelImportsPanel } from './model-imports'

const api = '/api/workspace-items'
const control = 'min-w-0 rounded-lg bg-muted px-2.5 py-2 text-xs focus-visible:outline-ring'
const action =
  'flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50'
const dimensions = (size: number[]) =>
  `${size.map((n) => Number((n * 100).toPrecision(4))).join(' × ')} cm`

export function EditorItemsPanel() {
  const i18n = usePascalI18n()
  const [view, setView] = useState<'built-in' | 'workspace' | 'imports'>('built-in')
  const workspace = view === 'workspace'
  const [items, setItems] = useState<AssetInput[]>([])
  const [draft, setDraft] = useState<PreparedItem | null>(null)
  const [name, setName] = useState('')
  const [width, setWidth] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // An item the import screen asked to show: marked, and focused once when it is listed.
  const [shownItemId, setShownItemId] = useState<string | null>(null)
  const focusShown = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const failed = i18n._({
    id: 'app.items.failure',
    message: 'Could not update the library. Try again.',
  })
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setBusy(true)
      setError('')
      try {
        const response = await fetch(api, { signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Load failed')
        const data = await response.json()
        if (!signal?.aborted) setItems(data.items)
      } catch {
        if (!signal?.aborted) setError(failed)
      } finally {
        if (!signal?.aborted) setBusy(false)
      }
    },
    [failed],
  )
  useEffect(() => {
    if (!workspace) return
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh, workspace])

  async function prepare(file: File) {
    setBusy(true)
    setError('')
    try {
      const model = await (await import('@/lib/import-item')).prepareItem(file)
      setDraft(model)
      setName(file.name.replace(/\.[^.]+$/, '').slice(0, 100))
      setWidth(String(Number((model.size.x * (model.stl ? 0.1 : 100)).toPrecision(6))))
    } catch {
      setError(
        i18n._({
          id: 'app.items.invalid',
          message: 'Choose a self-contained GLB or a solid STL up to 16 MiB.',
        }),
      )
    } finally {
      setBusy(false)
    }
  }
  const scale = draft ? Number(width) / (100 * draft.size.x) : 0
  const valid = Number.isFinite(scale) && scale > 0
  async function save() {
    if (!draft || !valid || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      const item: AssetInput = await (await import('@/lib/import-item')).uploadItem(
        draft,
        name.trim(),
        scale,
      )
      setItems((prev) => [item, ...prev.filter((other) => other.id !== item.id)])
      setDraft(null)
      setQuery('')
    } catch {
      setError(failed)
    } finally {
      setBusy(false)
    }
  }
  async function remove(item: AssetInput) {
    if (
      !window.confirm(
        i18n._({
          id: 'app.items.confirm',
          message: 'Remove this item from the library? Placed copies will stay in their projects.',
        }),
      )
    )
      return
    setBusy(true)
    setError('')
    try {
      const response = await fetch(`${api}?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Remove failed')
      setItems((prev) => prev.filter((other) => other.id !== item.id))
    } catch {
      setError(failed)
    } finally {
      setBusy(false)
    }
  }
  const matches = items.filter((item) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase()),
  )
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mx-2 mt-2 flex rounded-xl bg-muted p-1">
        {(
          [
            ['built-in', i18n._({ id: 'app.items.builtIn', message: 'Built-in' })],
            ['workspace', i18n._({ id: 'app.items.workspace', message: 'Workspace' })],
            ['imports', i18n._({ id: 'app.items.imports', message: 'Imports' })],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            disabled={busy}
            onClick={() => {
              setView(id)
              setShownItemId(null)
            }}
            className="flex-1 rounded-lg py-1.5 text-xs font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
          >
            {label}
          </button>
        ))}
      </div>
      {view === 'built-in' ? (
        <div className="min-h-0 flex-1">
          <ItemsPanel showSourceFilter={false} showTagFilters={false} />
        </div>
      ) : view === 'imports' ? (
        <ModelImportsPanel
          onShowItem={(itemId) => {
            setQuery('')
            setShownItemId(itemId)
            focusShown.current = true
            setView('workspace')
          }}
          onPlaceItem={activateCatalogItem}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {draft ? (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault()
                void save()
              }}
            >
              <img
                alt={name}
                src={draft.preview}
                className="mx-auto aspect-square w-full max-w-52 rounded-xl"
              />
              <label className="grid gap-1">
                {i18n._({ id: 'app.items.name', message: 'Item name' })}
                <input
                  className={control}
                  value={name}
                  maxLength={100}
                  required
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="grid gap-1">
                {i18n._({ id: 'app.items.width', message: 'Width (cm)' })}
                <input
                  className={control}
                  type="number"
                  required
                  step="any"
                  min="0"
                  value={width}
                  onChange={(e) => setWidth(e.target.value)}
                />
              </label>
              {draft.stl && (
                <label className="flex items-center justify-between">
                  {i18n._({ id: 'app.items.units', message: 'STL units' })}
                  <select
                    className={control}
                    defaultValue="0.1"
                    onChange={(e) =>
                      setWidth(
                        String(Number((draft.size.x * Number(e.target.value)).toPrecision(6))),
                      )
                    }
                  >
                    <option value="0.1">mm</option>
                    <option value="1">cm</option>
                    <option value="100">m</option>
                    <option value="2.54">in</option>
                  </select>
                </label>
              )}
              {valid && (
                <p className="text-muted-foreground">
                  {dimensions(draft.size.toArray().map((n) => n * scale))}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setDraft(null)
                    setError('')
                  }}
                  className={control}
                >
                  {i18n._({ id: 'app.items.cancel', message: 'Cancel' })}
                </button>
                <button
                  type="submit"
                  className={`${action} flex-1`}
                  disabled={busy || !name.trim() || !valid}
                >
                  {busy ? (
                    <LoaderCircle className="size-4 animate-spin" />
                  ) : (
                    <Plus className="size-4" />
                  )}
                  {i18n._({ id: 'app.items.save', message: 'Add to library' })}
                </button>
              </div>
            </form>
          ) : (
            <>
              <input
                ref={input}
                type="file"
                className="hidden"
                accept=".glb,.stl"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) void prepare(file)
                }}
              />
              <button
                type="button"
                disabled={busy}
                className={action}
                onClick={() => input.current?.click()}
              >
                {busy ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <Upload className="size-4" />
                )}
                {i18n._({ id: 'app.items.upload', message: 'Upload GLB or STL' })}
              </button>
              <div className="flex items-center gap-2">
                <input
                  className={`${control} flex-1`}
                  placeholder={i18n._({ id: 'app.items.search', message: 'Search workspace' })}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <button
                  type="button"
                  aria-label={i18n._({ id: 'app.items.refresh', message: 'Refresh library' })}
                  className="rounded-lg p-2 hover:bg-muted"
                  disabled={busy}
                  onClick={() => void refresh()}
                >
                  <RefreshCw className="size-4" />
                </button>
              </div>
              {!busy && !matches.length && !error && (
                <p className="text-muted-foreground">
                  {query
                    ? i18n._({ id: 'app.items.noMatch', message: 'No matching items' })
                    : i18n._({
                        id: 'app.items.empty',
                        message: 'Add a model up to 16 MiB to reuse it in any project.',
                      })}
                </p>
              )}
              <div className="divide-y divide-border">
                {matches.map((item) => (
                  <div key={item.id} className="flex items-center gap-1 py-1">
                    <button
                      type="button"
                      ref={
                        item.id === shownItemId
                          ? (element) => {
                              if (!element || !focusShown.current) return
                              focusShown.current = false
                              element.scrollIntoView({ block: 'nearest' })
                              element.focus()
                            }
                          : undefined
                      }
                      aria-current={item.id === shownItemId || undefined}
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-lg p-1.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-[current=true]:bg-muted"
                      onClick={() => activateCatalogItem(item)}
                    >
                      <img
                        alt=""
                        className="size-14 rounded-lg object-contain"
                        src={resolveArtifactUrl(item.thumbnail) ?? item.thumbnail}
                      />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{item.name}</span>
                        {item.dimensions && (
                          <span className="text-[11px] text-muted-foreground">
                            {dimensions(item.dimensions)}
                          </span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-destructive"
                      aria-label={i18n._({
                        id: 'app.items.remove',
                        message: 'Remove from library',
                      })}
                      disabled={busy}
                      onClick={() => void remove(item)}
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
