/**
 * Extract image File objects from a paste ClipboardEvent.
 * Returns an empty array when clipboard only holds text so normal text pasting is never interrupted.
 */
export function extractClipboardImageFiles(e: ClipboardEvent): File[] {
  const dt = e.clipboardData
  if (!dt) return []

  const rawFiles: File[] = []
  const seenKeys = new Set<string>()

  const pushUnique = (f: File | null) => {
    if (!f || !f.type.startsWith('image/')) return
    const sig = `${f.type}:${f.size}:${f.name}`
    if (seenKeys.has(sig)) return
    seenKeys.add(sig)
    rawFiles.push(f)
  }

  // Prefer items first (covers screenshots & copied images in Chrome/Edge)
  for (const item of Array.from(dt.items || [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      pushUnique(item.getAsFile())
    }
  }
  // Fallback to clipboardData.files (covers copied files from Windows Explorer)
  if (rawFiles.length === 0) {
    for (const f of Array.from(dt.files || [])) {
      pushUnique(f)
    }
  }

  if (rawFiles.length === 0) return []

  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`

  return rawFiles.map((f, idx) => {
    const ext =
      f.type === 'image/jpeg'
        ? '.jpg'
        : f.type === 'image/webp'
          ? '.webp'
          : f.type === 'image/gif'
            ? '.gif'
            : '.png'
    const isGeneric = !f.name || /^image\.(png|jpe?g|webp|gif)$/i.test(f.name)
    if (!isGeneric) return f
    const suffix = rawFiles.length > 1 ? `_${idx + 1}` : ''
    return new File([f], `粘贴图片_${stamp}${suffix}${ext}`, {
      type: f.type || 'image/png',
      lastModified: Date.now(),
    })
  })
}
