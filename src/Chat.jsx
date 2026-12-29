import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from './lib/supabase'
import { receiptPresentation } from './lib/chatReceipts'
import { pictureUrls } from './lib/profilePictures'
import UploadedFileViewer from './UploadedFileViewer'

const attachmentTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
const maxAttachmentBytes = 5 * 1024 * 1024

function errorMessage(error, fallback) {
  return typeof error?.message === 'string' ? error.message : fallback
}

export default function Chat({ userId, isReviewer = false, initialChannel = 'support', initialCustomerId = null }) {
  const [access, setAccess] = useState(null)
  const [channel, setChannel] = useState(initialChannel)
  const [conversations, setConversations] = useState([])
  const [members, setMembers] = useState([])
  const [customerId, setCustomerId] = useState(initialCustomerId)
  const [messages, setMessages] = useState([])
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [viewingFile, setViewingFile] = useState(null)
  const [communityPictures, setCommunityPictures] = useState({})
  const [receipts, setReceipts] = useState({})
  const [body, setBody] = useState('')
  const [file, setFile] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pictureError, setPictureError] = useState('')
  const [deletingId, setDeletingId] = useState('')
  const [cleanupPaths, setCleanupPaths] = useState([])
  const [cleanupBusy, setCleanupBusy] = useState(false)
  const [cleanupError, setCleanupError] = useState('')
  const fileInput = useRef(null)
  const messageRequest = useRef(0)
  const messagesRef = useRef([])
  const messageList = useRef(null)
  const stickToBottom = useRef(true)
  const seenMessages = useRef(new Set())

  const refreshAccess = useCallback(async () => {
    const { data, error: requestError } = await supabase.rpc('get_chat_access')
    if (requestError) throw requestError
    const row = Array.isArray(data) ? data[0] : data
    if (!row) throw new Error('Could not verify chat access.')
    setAccess(row)
    if (row.is_agent) {
      const [inbox, memberList] = await Promise.all([
        supabase.rpc('get_support_conversations'),
        supabase.rpc('get_chat_community_members'),
      ])
      if (inbox.error) throw inbox.error
      if (memberList.error) throw memberList.error
      setConversations(inbox.data ?? [])
      setMembers(memberList.data ?? [])
    }
    return row
  }, [])

  const refreshMessages = useCallback(async (currentAccess, older = false) => {
    const requestId = ++messageRequest.current
    if (!currentAccess || (channel === 'support' && (!currentAccess.support_available || (currentAccess.is_agent && !customerId)))
      || (channel === 'community' && !currentAccess.is_community_member)) {
      setMessages([])
      messagesRef.current = []
      return
    }
    const oldest = older ? messagesRef.current[0] : null
    if (older && !oldest) return
    const { data, error: requestError } = await supabase.rpc('get_chat_messages', {
      p_channel: channel,
      p_customer_id: channel === 'support' && currentAccess.is_agent ? customerId : null,
      p_before_created_at: oldest?.created_at ?? null,
      p_before_id: oldest?.id ?? null,
    })
    if (requestError) throw requestError
    if (requestId !== messageRequest.current) return
    const newRows = [...(data ?? [])].reverse()
    const combined = older ? [...newRows, ...messagesRef.current] : [...messagesRef.current, ...newRows]
    let rows = Array.from(new Map(combined.map((message) => [message.id, message])).values())
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    if (channel === 'community' && rows.length) {
      const existingIds = new Set()
      for (let index = 0; index < rows.length; index += 100) {
        const { data: existing, error: existingError } = await supabase.rpc('existing_community_message_ids', {
          p_message_ids: rows.slice(index, index + 100).map((message) => message.id),
        })
        if (existingError) throw existingError
        for (const item of existing ?? []) existingIds.add(item.message_id)
      }
      if (requestId !== messageRequest.current) return
      rows = rows.filter((message) => existingIds.has(message.id))
    }
    if (older || messagesRef.current.length === 0) setHasOlderMessages(newRows.length === 100)
    messagesRef.current = rows
    setMessages(rows)
    if (channel === 'community') {
      try {
        const pictures = {}
        for (let index = 0; index < rows.length; index += 100) {
          const { data: paths, error: pictureError } = await supabase.rpc('get_community_picture_paths', {
            p_message_ids: rows.slice(index, index + 100).map((message) => message.id),
          })
          if (pictureError) throw pictureError
          const urlsByPath = await pictureUrls(paths.map((item) => item.object_path))
          for (const item of paths) pictures[item.message_id] = urlsByPath[item.object_path]
        }
        if (requestId === messageRequest.current) {
          setCommunityPictures(pictures)
          setPictureError('')
        }
      } catch (pictureError) {
        if (requestId === messageRequest.current) {
          setCommunityPictures({})
          setPictureError('')
          setPictureError(errorMessage(pictureError, 'Could not load community pictures.'))
        }
      }
    }
    const receiptMessages = rows.filter((message) => currentAccess.is_agent || message.is_mine)
    const statuses = []
    for (let index = 0; index < receiptMessages.length; index += 100) {
      const { data: statusRows, error: statusError } = await supabase.rpc('get_chat_receipt_status', {
        p_message_ids: receiptMessages.slice(index, index + 100).map((message) => message.id),
      })
      if (statusError) throw statusError
      statuses.push(...statusRows)
    }
    if (requestId === messageRequest.current) {
      const byId = new Map(statuses.map((item) => [item.message_id, item]))
      setReceipts(Object.fromEntries(receiptMessages.map((message) => [message.id, byId.get(message.id) ?? null])))
    }
  }, [channel, customerId])

  useEffect(() => {
    if (!supabase || !userId) return undefined
    let active = true
    async function refresh() {
      try {
        const currentAccess = await refreshAccess()
        if (active) await refreshMessages(currentAccess)
        if (active) setError('')
      } catch (requestError) {
        if (active) setError(errorMessage(requestError, 'Could not load chat.'))
      } finally {
        if (active) setLoading(false)
      }
    }
    refresh()
    const timer = window.setInterval(refresh, 10000)
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    const requestCounter = messageRequest
    return () => {
      active = false
      requestCounter.current++
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [refreshAccess, refreshMessages, userId])

  const refreshModeratedAttachments = useCallback(async () => {
    const { data, error: requestError } = await supabase.rpc('pending_moderated_chat_attachments')
    if (requestError) throw requestError
    setCleanupPaths((data ?? []).map((item) => item.path))
    setCleanupError('')
  }, [])

  useEffect(() => {
    if (!supabase || !isReviewer || channel !== 'community') return undefined
    let active = true
    supabase.rpc('pending_moderated_chat_attachments').then(({ data, error: requestError }) => {
      if (!active) return
      if (requestError) setCleanupError(errorMessage(requestError, 'Could not check moderated attachments.'))
      else {
        setCleanupPaths((data ?? []).map((item) => item.path))
        setCleanupError('')
      }
    }).catch((requestError) => {
      if (active) setCleanupError(errorMessage(requestError, 'Could not check moderated attachments.'))
    })
    return () => { active = false }
  }, [channel, isReviewer])

  useEffect(() => {
    if (stickToBottom.current && messageList.current) {
      messageList.current.scrollTop = messageList.current.scrollHeight
    }
  }, [messages])

  useEffect(() => {
    const container = messageList.current
    if (!container) return undefined
    if (!('IntersectionObserver' in window)) return undefined
    let active = true
    const seen = seenMessages.current
    const observer = new IntersectionObserver((entries) => {
      if (!active || document.visibilityState !== 'visible') return
      const ids = entries.filter((entry) => entry.isIntersecting)
        .map((entry) => entry.target.dataset.receiptId)
        .filter((id) => id && !seen.has(id))
      if (!ids.length) return
      for (const id of ids) seen.add(id)
      for (let index = 0; index < ids.length; index += 100) {
        const batch = ids.slice(index, index + 100)
        const failed = (requestError) => {
          for (const id of batch) seen.delete(id)
          if (active) setError(errorMessage(requestError, 'Could not update read receipts.'))
        }
        Promise.resolve(supabase.rpc('mark_chat_messages_seen', { p_message_ids: batch })).then(({ data, error: requestError }) => {
          if (requestError) failed(requestError)
          else if (data > 0) {
            window.dispatchEvent(new Event('reap:notifications-changed'))
          }
        }, failed)
      }
    }, { root: container, threshold: 0.1 })
    const observe = () => {
      observer.disconnect()
      if (document.visibilityState === 'visible') {
        container.querySelectorAll('[data-receipt-id]').forEach((element) => observer.observe(element))
      }
    }
    observe()
    document.addEventListener('visibilitychange', observe)
    return () => {
      active = false
      observer.disconnect()
      document.removeEventListener('visibilitychange', observe)
    }
  }, [messages])

  function resetConversation() {
    messageRequest.current++
    messagesRef.current = []
    setMessages([])
    setViewingFile(null)
    setCommunityPictures({})
    setReceipts({})
    seenMessages.current = new Set()
    setHasOlderMessages(false)
    setLoading(true)
    setBody('')
    setFile(null)
    stickToBottom.current = true
    if (fileInput.current) fileInput.current.value = ''
  }

  async function loadOlder() {
    setLoadingOlder(true)
    setError('')
    stickToBottom.current = false
    try {
      await refreshMessages(access, true)
    } catch (requestError) {
      setError(errorMessage(requestError, 'Could not load older messages.'))
    } finally {
      setLoadingOlder(false)
    }
  }

  async function cleanupModeratedAttachments(paths = cleanupPaths) {
    setCleanupBusy(true)
    setCleanupError('')
    try {
      if (paths.length) {
        const { error: removeError } = await supabase.storage.from('chat-attachments').remove(paths)
        if (removeError) throw removeError
      }
      await refreshModeratedAttachments()
    } catch (requestError) {
      try { await refreshModeratedAttachments() } catch { setCleanupPaths(paths) }
      setCleanupError(`Could not remove moderated attachments: ${errorMessage(requestError, 'Try again.')}`)
    } finally {
      setCleanupBusy(false)
    }
  }

  async function deleteCommunityMessage(message) {
    if (!window.confirm('Delete this community message for everyone?')) return
    setDeletingId(message.id)
    setError('')
    try {
      const { data: attachmentPath, error: requestError } = await supabase.rpc('delete_community_message', {
        p_message_id: message.id,
      })
      if (requestError) throw requestError
      messageRequest.current++
      messagesRef.current = messagesRef.current.filter((item) => item.id !== message.id)
      setMessages(messagesRef.current)
      setViewingFile(null)
      window.dispatchEvent(new Event('reap:notifications-changed'))
      if (attachmentPath) await cleanupModeratedAttachments([attachmentPath])
    } catch (requestError) {
      setError(errorMessage(requestError, 'Could not delete the community message.'))
    } finally {
      setDeletingId('')
    }
  }

  function openAttachment(message) {
    setViewingFile({
      title: message.attachment_name || 'Chat attachment',
      getUrl: async () => {
        const { data, error: linkError } = await supabase.functions.invoke('chat-attachment-urls', {
          body: { paths: [message.attachment_path] },
        })
        if (linkError) throw linkError
        if (!Array.isArray(data?.urls) || data.urls.length !== 1 || typeof data.urls[0] !== 'string') {
          throw new Error('Could not verify attachment link.')
        }
        return data.urls[0]
      },
    })
  }

  async function sendMessage(event) {
    event.preventDefault()
    setError('')
    if (!body.trim() && !file) {
      setError('Enter a message or attach a file.')
      return
    }
    if (file && (!attachmentTypes.includes(file.type) || file.size > maxAttachmentBytes || file.size === 0)) {
      setError('Choose a JPG, PNG, WebP or PDF file up to 5 MB.')
      return
    }
    if (file && file.name.length > 255) {
      setError('Attachment names must be 255 characters or fewer.')
      return
    }

    setBusy(true)
    let uploadedPath = null
    let saved = false
    try {
      if (file) {
        uploadedPath = crypto.randomUUID()
        const { error: uploadError } = await supabase.storage.from('chat-attachments')
          .upload(uploadedPath, file, { contentType: file.type, upsert: false })
        if (uploadError) {
          uploadedPath = null
          throw uploadError
        }
      }
      const { error: sendError } = await supabase.rpc('send_chat_message', {
        p_channel: channel,
        p_customer_id: channel === 'support' && access.is_agent ? customerId : null,
        p_body: body,
        p_attachment_path: uploadedPath,
        p_attachment_name: file?.name ?? null,
      })
      if (sendError) throw sendError
      saved = true
      setBody('')
      setFile(null)
      if (fileInput.current) fileInput.current.value = ''
      await refreshMessages(access)
      if (access.is_agent) await refreshAccess()
    } catch (requestError) {
      let message = saved
        ? `Your message was sent, but chat could not refresh: ${errorMessage(requestError, 'Unknown error.')}`
        : errorMessage(requestError, 'Could not send your message.')
      if (uploadedPath && !saved) {
        const { error: cleanupError } = await supabase.storage.from('chat-attachments').remove([uploadedPath])
        if (cleanupError) message += ' The unlinked attachment could not be removed; contact support.'
      }
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  if (!supabase || !userId) {
    return <p className="preview-modal-note">Sign in with a configured account to use chat.</p>
  }

  const canChat = access && (channel === 'community'
    ? access.is_community_member
    : access.support_available && (!access.is_agent || customerId))

  return (
    <section className="chat-page">
      <div className="chat-tabs" aria-label="Chat channels">
        {['support', 'community'].map((value) => (
          <button key={value} type="button" disabled={busy || Boolean(deletingId)} className={channel === value ? 'chat-tab selected' : 'chat-tab'}
            onClick={() => { if (channel !== value) { resetConversation(); setChannel(value) } }}
            aria-pressed={channel === value}>{value === 'support' ? 'Support chat' : 'Community'}</button>
        ))}
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {pictureError && <p className="auth-error" role="alert">{pictureError}</p>}
      {isReviewer && channel === 'community' && cleanupError && <p className="auth-error" role="alert">{cleanupError}</p>}
      {isReviewer && channel === 'community' && (cleanupPaths.length > 0 || cleanupError) && (
        <div className="chat-moderation-cleanup">
          <span>{cleanupPaths.length > 0 ? `${cleanupPaths.length} moderated attachment${cleanupPaths.length === 1 ? '' : 's'} awaiting cleanup.` : 'Moderated attachment cleanup needs checking.'}</span>
          <button className="secondary-button" type="button" disabled={cleanupBusy} onClick={() => cleanupModeratedAttachments()}>{cleanupBusy ? 'Cleaning…' : cleanupPaths.length ? 'Retry cleanup' : 'Check cleanup'}</button>
        </div>
      )}
      {!('IntersectionObserver' in window) && <p className="auth-error" role="alert">Your browser cannot track message read receipts. Please update your browser.</p>}
      {loading && !access ? <p>Loading chat…</p> : access && (
        <div className="chat-layout">
          {access.is_agent && channel === 'support' && (
            <aside className="chat-list">
              <h2>Support inbox</h2>
              {conversations.map((conversation) => (
                <button key={conversation.customer_id} type="button"
                  disabled={busy}
                  className={customerId === conversation.customer_id ? 'chat-list-item selected' : 'chat-list-item'}
                  onClick={() => { if (customerId !== conversation.customer_id) { resetConversation(); setCustomerId(conversation.customer_id) } }}>
                  <strong>{conversation.display_name || 'User'}</strong>
                  <span>{conversation.email}</span>
                </button>
              ))}
              {conversations.length === 0 && <p>No support conversations yet.</p>}
            </aside>
          )}
          {access.is_agent && channel === 'community' && (
            <aside className="chat-list">
              <h2>Community members</h2>
              <p>All registered accounts join automatically.</p>
              {members.map((member) => <p key={member.user_id}><strong>{member.display_name || 'User'}</strong><br />{member.email}</p>)}
              {members.length === 0 && <p>No community members found.</p>}
            </aside>
          )}
          <div className="chat-conversation">
            <div className="chat-heading">
              <h2>{channel === 'support' ? 'Support chat' : 'Community'}</h2>
              <p>{channel === 'support' ? 'Your conversation with support is private.' : 'Messages are visible to community members.'}</p>
            </div>
            {!access.support_available && channel === 'support' ? (
              <p className="chat-empty">Support chat is not configured yet.</p>
            ) : channel === 'community' && !access.is_community_member ? (
              <p className="chat-empty">Community access is unavailable. Please contact support.</p>
            ) : channel === 'support' && access.is_agent && !customerId ? (
              <p className="chat-empty">Select a support conversation.</p>
            ) : (
              <>
                <div className="chat-messages" ref={messageList} aria-live="polite"
                  onScroll={(event) => {
                    const element = event.currentTarget
                    stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60
                  }}>
                  {hasOlderMessages && <button className="secondary-button" type="button" onClick={loadOlder} disabled={loadingOlder}>{loadingOlder ? 'Loading…' : 'Load older messages'}</button>}
                  {messages.map((message) => {
                    const indicator = receiptPresentation(receipts[message.id])
                    return (
                    <article key={message.id} data-receipt-id={message.is_mine ? undefined : message.id} className={message.is_mine ? 'chat-message mine' : 'chat-message'}>
                      <div className="chat-message-meta">
                        {communityPictures[message.id] && <img className="chat-profile-picture" src={communityPictures[message.id]} alt="" />}
                        <strong>{message.is_mine ? 'You' : message.sender_label}</strong><time dateTime={message.created_at}>{new Date(message.created_at).toLocaleString()}</time>
                        {isReviewer && channel === 'community' && (
                          <button className="chat-delete-message" type="button" disabled={Boolean(deletingId)} onClick={() => deleteCommunityMessage(message)} aria-label={`Delete message from ${message.is_mine ? 'you' : message.sender_label}`}>
                            {deletingId === message.id ? 'Deleting…' : 'Delete'}
                          </button>
                        )}
                      </div>
                      {message.body && <p>{message.body}</p>}
                      {message.attachment_path && <button className="chat-attachment" type="button" onClick={() => openAttachment(message)}>{message.attachment_name || 'View attachment'}</button>}
                      {message.is_mine && (
                        <span className={`chat-receipt ${indicator.read ? 'read' : ''}`} role="img" aria-label={indicator.label} title={indicator.label}>
                          {indicator.text}
                        </span>
                      )}
                      {access.is_agent && receipts[message.id] && (
                        <details className="chat-readers">
                          <summary>Read by {receipts[message.id].read_count} of {receipts[message.id].recipient_count}</summary>
                          {receipts[message.id].readers.length === 0 ? <p>No recipients have read this message yet.</p> : (
                            <ul>{receipts[message.id].readers.map((reader, index) => <li key={`${reader.read_at}-${index}`}>{reader.name}{reader.email ? ` (${reader.email})` : ''}</li>)}</ul>
                          )}
                        </details>
                      )}
                    </article>
                    )
                  })}
                  {!loading && messages.length === 0 && <p className="chat-empty">No messages yet.</p>}
                </div>
                <form className="chat-compose" onSubmit={sendMessage}>
                  <label htmlFor="chat-message">Message</label>
                  <textarea id="chat-message" value={body} onChange={(event) => setBody(event.target.value)} maxLength={4000} rows={3} disabled={!canChat || busy} />
                  <label htmlFor="chat-attachment">Attachment (optional): JPG, PNG, WebP or PDF, up to 5 MB</label>
                  <input id="chat-attachment" ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(event) => setFile(event.target.files?.[0] ?? null)} disabled={!canChat || busy} />
                  <button className="primary-button" type="submit" disabled={!canChat || busy}>{busy ? 'Sending…' : 'Send message'}</button>
                </form>
              </>
            )}
          </div>
        </div>
      )}
      {viewingFile && <UploadedFileViewer file={viewingFile} onClose={() => setViewingFile(null)} />}
    </section>
  )
}
