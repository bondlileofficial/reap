const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])

export async function fetchUploadedFile(url, signal) {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('Could not load this file. Please try again.')
  const file = await response.blob()
  if (!supportedTypes.has(file.type.toLowerCase())) {
    throw new Error('This file type cannot be previewed.')
  }
  return file
}
