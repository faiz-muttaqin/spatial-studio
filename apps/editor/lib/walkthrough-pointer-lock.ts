/**
 * Lock the pointer on the 3D canvas inside the walkthrough click, as Preview
 * does. A refused lock (the browser's re-lock cooldown) is fine: clicking the
 * canvas locks it.
 */
export function requestWalkthroughPointerLock() {
  const canvas = document.querySelector<HTMLCanvasElement>('[data-pascal-viewer-3d] canvas')
  if (!canvas) return
  if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = -1
  canvas.focus({ preventScroll: true })
  if (document.pointerLockElement === canvas) return
  try {
    const result = canvas.requestPointerLock?.() as Promise<void> | undefined
    result?.catch?.(() => {})
  } catch {
    // Clicking the canvas still locks.
  }
}
