import { supabase } from './supabase'

export async function pictureUrls(paths) {
  const unique = [...new Set(paths)]
  const urls = {}
  for (let index = 0; index < unique.length; index += 100) {
    const batch = unique.slice(index, index + 100)
    const { data, error } = await supabase.functions.invoke('profile-picture-urls', { body: { paths: batch } })
    if (error) throw error
    if (!Array.isArray(data?.urls) || data.urls.length !== batch.length || data.urls.some((url) => typeof url !== 'string')) {
      throw new Error('Could not verify profile picture links.')
    }
    batch.forEach((path, itemIndex) => { urls[path] = data.urls[itemIndex] })
  }
  return urls
}
