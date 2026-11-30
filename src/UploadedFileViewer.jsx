import { useEffect, useRef, useState } from 'react'
import { fetchUploadedFile } from './lib/uploadedFile'

export default function UploadedFileViewer({ file, onClose }) {
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  const closeButton = useRef(null)

  useEffect(() => {
    const previousFocus = document.activeElement
    closeButton.current?.focus()
    return () => previousFocus?.focus()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl
    async function load() {
      try {
        const signedUrl = await file.getUrl()
        if (controller.signal.aborted) return
        const blob = await fetchUploadedFile(signedUrl, controller.signal)
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setPreview({ url: objectUrl, type: blob.type.toLowerCase() })
      } catch {
        if (!controller.signal.aborted) {
          setError('Could not open this file. Please close the viewer and try again.')
        }
      }
    }
    load()
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [file])

  return (
    <div className="modal-backdrop uploaded-file-backdrop" onClick={onClose}>
      <section className="modal uploaded-file-modal" role="dialog" aria-modal="true" aria-labelledby="uploaded-file-title"
        onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
        <h2 id="uploaded-file-title">{file.title}</h2>
        <button ref={closeButton} className="modal-close" type="button" onClick={onClose} aria-label="Close file viewer">×</button>
        {error ? <p className="auth-error" role="alert">{error}</p> : !preview ? <p role="status">Loading file…</p> : (
          <>
            {preview.type === 'application/pdf'
              ? <iframe className="uploaded-file-pdf" title={file.title} src={`${preview.url}#toolbar=0`} />
              : <img className="uploaded-file-image" src={preview.url} alt={file.title} />}
            {preview.type === 'application/pdf' && (
              <a className="uploaded-file-download" href={preview.url} download={file.title}>Download PDF</a>
            )}
          </>
        )}
      </section>
    </div>
  )
}
