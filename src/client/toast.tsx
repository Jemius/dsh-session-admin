/**
 * Plugin-owned transient toasts.
 *
 * The toast TEXT is deliberately not component state: a session-scoped caller
 * (the header delete button) is unmounted by the runtime when its session
 * clears, so component-held toast state would die with it. The queue therefore
 * lives at module scope and one {@link ToastStack} — rendered from the
 * `shell.overlay` seat — renders it for as long as the plugin is mounted, so a
 * plugin reload tears down the React tree instead of leaving orphan body roots
 * behind.
 *
 * The primitive `Toast` portals itself to `document.body` and owns its own
 * fade/hold timer, so the stack only owns the queue: registering it in the
 * frame's floating layer keeps React ownership with the plugin while the
 * banner keeps its own top-center placement. A composition that mounts no
 * overlay seat falls back to a detached per-toast root, which is exactly the
 * old behaviour and keeps the plugin usable there.
 */
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './styles.module.css'

/** One queued toast; `key` also keys the React element so a repeat re-shows. */
interface ToastEntry {
  key: number
  text: string
}

let nextKey = 1
let entries: readonly ToastEntry[] = []

/** Live stacks; empty means no overlay seat is mounted in this composition. */
const subscribers = new Set<(entries: readonly ToastEntry[]) => void>()

/** Publish the current queue to every mounted stack. */
function publish(): void {
  for (const subscriber of subscribers) subscriber(entries)
}

/** Queue one toast. */
function push(text: string): void {
  entries = [...entries, { key: nextKey, text }]
  nextKey += 1
  publish()
}

/** Drop one finished toast. */
function retire(key: number): void {
  entries = entries.filter(entry => entry.key !== key)
  publish()
}

/**
 * The plugin's toast stack, registered into the frame's `shell.overlay` seat
 * (a list slot: additive, and click-through until an entry opts in).
 * @returns the (visually empty) queue host; each `Toast` portals itself.
 */
export function ToastStack() {
  const [list, setList] = useState<readonly ToastEntry[]>(entries)
  useEffect(() => {
    subscribers.add(setList)
    // Adopt anything raised before the seat mounted (boot races, HMR reload).
    setList(entries)
    return () => { subscribers.delete(setList) }
  }, [])
  return (
    <div className={css.dsmToastLayer}>
      {list.map(entry => (
        <Toast key={entry.key} text={entry.text} onDone={() => { retire(entry.key) }} />
      ))}
    </div>
  )
}

/**
 * Fallback for a composition with no overlay seat: one detached React root per
 * toast, removed when the banner completes.
 * @param text - the banner copy.
 */
function showDetachedToast(text: string): void {
  if (typeof document === 'undefined') return
  const host = document.createElement('div')
  host.setAttribute('data-dsm-toast', '')
  document.body.appendChild(host)
  const root = createRoot(host)
  const cleanup = (): void => {
    try {
      root.unmount()
    } catch {
      // Root already unmounted (double onDone) — the removal below is enough.
    }
    host.remove()
  }
  root.render(<Toast text={text} onDone={cleanup} />)
}

/**
 * Show one transient banner, outliving whichever component raised it.
 * @param text - resolved, already-localized copy.
 */
export function showToast(text: string): void {
  if (subscribers.size > 0) {
    push(text)
    return
  }
  showDetachedToast(text)
}
