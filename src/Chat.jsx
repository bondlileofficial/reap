import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from './lib/supabase'

const attachmentTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
const maxAttachmentBytes = 5 * 1024 * 1024

function errorMessage(error, fallback) {
  return typeof error?.message === 'string' ? error.message : fallback
}

export default function Chat({ userId, initialChannel = 'support', initialCustomerId = null }) {
  const [access, setAccess] = useState(null)
  const [channel, setChannel] = useState(initialChannel)
  const [conversations, setConversations] = useState([])
  const [members, setMembers] = useState([])
  const [customerId, setCustomerId] = useState(initialCustomerId)
  const [messages, setMessages] = useState([])
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [attachmentUrls, setAttachmentUrls] = useState({})
  const [body, setBody] = useState('')
  const [file, setFile] = useState(null)
  const [memberEmail, setMemberEmail] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [memberBusy, setMemberBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const fileInput = useRef(null)
  const messageRequest = useRef(0)
  const messagesRef = useRef([])
  const messageList = useRef(null)
  const stickToBottom = useRef(true)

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
      setAttachmentUrls({})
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
    const rows = Array.from(new Map(combined.map((message) => [message.id, message])).values())
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    const attachments = rows.filter((message) => message.attachment_path)
    const urls = []
    for (let index = 0; index < attachments.length; index += 100) {
      const batch = attachments.slice(index, index + 100)
      const { data: links, error: linkError } = await supabase.functions.invoke('chat-attachment-urls', {
        body: { paths: batch.map((message) => message.attachment_path) },
      })
      if (linkError) throw linkError
      if (!Array.isArray(links?.urls) || links.urls.length !== batch.length
        || links.urls.some((url) => typeof url !== 'string')) {
        throw new Error('Could not verify attachment links.')
      }
      urls.push(...batch.map((message, itemIndex) => [message.id, links.urls[itemIndex]]))
    }
    if (requestId !== messageRequest.current) return
    if (older || messagesRef.current.length === 0) setHasOlderMessages(newRows.length === 100)
    messagesRef.current = rows
    setMessages(rows)
    setAttachmentUrls(Object.fromEntries(urls))
    const incoming = rows.filter((message) => !message.is_mine)
    for (let index = 0; index < incoming.length; index += 100) {
      if (requestId !== messageRequest.current || document.visibilityState !== 'visible') break
      const { data: markedCount, error: markError } = await supabase.rpc('mark_chat_notifications_read', {
        p_message_ids: incoming.slice(index, index + 100).map((message) => message.id),
      })
      if (markError) throw markError
      if (markedCount > 0) window.dispatchEvent(new Event('reap:notifications-changed'))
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

  useEffect(() => {
    if (stickToBottom.current && messageList.current) {
      messageList.current.scrollTop = messageList.current.scrollHeight
    }
  }, [messages])

  function resetConversation() {
    messageRequest.current++
    messagesRef.current = []
    setMessages([])
    setAttachmentUrls({})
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

  async function sendMessage(event) {
    event.preventDefault()
    setError('')
    setNotice('')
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

  async function addMember(event) {
    event.preventDefault()
    setError('')
    setNotice('')
    setMemberBusy(true)
    try {
      const { error: requestError } = await supabase.rpc('add_chat_community_member', { p_email: memberEmail })
      if (requestError) throw requestError
      setMemberEmail('')
      setNotice('Community member added.')
      await refreshAccess()
    } catch (requestError) {
      setError(errorMessage(requestError, 'Could not add the community member.'))
    } finally {
      setMemberBusy(false)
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
          <button key={value} type="button" disabled={busy} className={channel === value ? 'chat-tab selected' : 'chat-tab'}
            onClick={() => { if (channel !== value) { resetConversation(); setChannel(value) } }}
            aria-pressed={channel === value}>{value === 'support' ? 'Support chat' : 'Community'}</button>
        ))}
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className="auth-notice" role="status">{notice}</p>}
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
              <form className="chat-add-member" onSubmit={addMember}>
                <label htmlFor="community-email">Add by account email</label>
                <input id="community-email" type="email" value={memberEmail} onChange={(event) => setMemberEmail(event.target.value)} required />
                <button className="secondary-button" type="submit" disabled={memberBusy}>{memberBusy ? 'Adding…' : 'Add member'}</button>
              </form>
              {members.map((member) => <p key={member.user_id}><strong>{member.display_name || 'User'}</strong><br />{member.email}</p>)}
              {members.length === 0 && <p>No members added yet.</p>}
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
              <p className="chat-empty">You have not been added to the community yet. Contact support to request access.</p>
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
                  {messages.map((message) => (
                    <article key={message.id} className={message.is_mine ? 'chat-message mine' : 'chat-message'}>
                      <div className="chat-message-meta"><strong>{message.is_mine ? 'You' : message.sender_label}</strong><time dateTime={message.created_at}>{new Date(message.created_at).toLocaleString()}</time></div>
                      {message.body && <p>{message.body}</p>}
                      {message.attachment_path && attachmentUrls[message.id] && <a href={attachmentUrls[message.id]} target="_blank" rel="noreferrer">{message.attachment_name}</a>}
                    </article>
                  ))}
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
    </section>
  )
}
