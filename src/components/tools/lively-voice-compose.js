import Morph from 'src/components/widgets/lively-morph.js'
import { VoiceCapture } from 'src/client/voice-capture.js'
import Terminal from 'src/client/terminal.js'
import ClaudeSessions, { ClaudeConversation } from 'src/client/claude-sessions.js'
import createWindowedList from 'src/client/windowed-list.js'

/*MD # Voice Chat
Floating dock (bottom-left) for programming Lively by voice. Tap the mic to record a burst;
each utterance transcribes through the [[VoiceCapture]] fallback chain (local whisper → OpenAI
→ browser) and lands as a **pending** bubble. Send assembles the pending bursts into one prompt
and runs a headless `claude -p` turn (base64→stdin, `--session-id`/`--resume`, JSON receipt).

The turn's real record is the Claude session JSONL — the single source of truth shared with
[[lively-claude-session]]. The dock renders that as a Messenger-style **conversation history**
(you right/accent, claude left/neutral, tools as muted chips), oldest at top. History is
virtualized ([[windowed-list]]): only the tail is loaded, older lines sit behind an estimated
spacer and page in on scroll-up, so an unknown, multi-thousand-message conversation stays cheap.
MD*/
export default class LivelyVoiceCompose extends Morph {

  static SESSION_KEY = 'lively4-voice-compose-session'
  static MODEL_KEY = 'lively4-voice-compose-model'
  static PAGE = 200            // JSONL lines loaded per page
  static PER_LINE_EST = 30     // px per unloaded line, for the leading spacer estimate
  // Model choices offered in the dock toggle. Sonnet is the default: for voice-sized edits it's
  // ~25% faster and ~35% cheaper than Opus, and most continuity lives in the files anyway.
  static MODELS = [
    { id: 'claude-sonnet-4-6', label: 'Sonnet · fast' },
    { id: 'claude-opus-4-8', label: 'Opus · deep' },
  ]

  // Append a fresh dock outside the world transform so it floats over windows.
  static async openFloating() {
    document.querySelectorAll('lively-voice-compose').forEach(e => e.remove())
    const el = await lively.create('lively-voice-compose')
    document.body.appendChild(el)
    return el
  }

  async initialize() {
    this.windowTitle = "Voice Chat"
    this.registerButtons()
    this._draft = this._draft || ''          // current message being typed/dictated
    // Claude turn config + thread. One session UUID threads the whole conversation
    // (--session-id on the first turn, --resume after); persisted so reopening continues it.
    this.project = this.project || 'lively4-core'
    this.permissionMode = this.permissionMode || 'bypassPermissions'
    this.claudeSessionId = this.claudeSessionId || localStorage.getItem(LivelyVoiceCompose.SESSION_KEY) || null
    this.model = this.model || localStorage.getItem(LivelyVoiceCompose.MODEL_KEY) || LivelyVoiceCompose.MODELS[0].id
    this.capture = new VoiceCapture()
    this.capture.onInterim = text => this.dictateInterim(text)

    this.setupDraft()
    this.setupControls()
    this.setStatus()
    this.loadHistory({ stick: true })   // non-blocking; creates the virtualizer once #history exists
  }

  // Create the virtualizer lazily. initialize() can run before the shadow template is stamped
  // in (this.get('#history') momentarily null), so we defer creation until the element exists.
  ensureHistory() {
    if (this.history) return this.history
    const el = this.get('#history')
    if (!el) return null
    this.history = createWindowedList(el, {
      estimate: it => this.estimateItem(it),
      render: it => this.renderItem(it),
      key: it => it.key,
      onReachTop: () => this.onLoadOlder(),
    })
    this.setupControls()   // template is stamped now — wire the model/session selects
    return this.history
  }

  // Populate + wire the model toggle and the conversation dropdown. Idempotent (re-runnable
  // before/after the template is stamped); the selects only get wired once.
  setupControls() {
    const ms = this.get('#modelSelect')
    if (ms && !ms._wired) {
      ms._wired = true
      ms.textContent = ''
      LivelyVoiceCompose.MODELS.forEach(m => {
        const o = document.createElement('option'); o.value = m.id; o.textContent = m.label; ms.appendChild(o)
      })
      ms.value = this.model
      ms.addEventListener('change', () => this.onModelSelect())
    }
    const ss = this.get('#sessionSelect')
    if (ss && !ss._wired) {
      ss._wired = true
      ss.addEventListener('change', () => this.onSessionSelect())
    }
    this.populateSessions()
  }

  onModelSelect() {
    const ms = this.get('#modelSelect')
    if (!ms) return
    this.model = ms.value
    localStorage.setItem(LivelyVoiceCompose.MODEL_KEY, this.model)
    const m = LivelyVoiceCompose.MODELS.find(x => x.id === this.model)
    this.setStatus('model → ' + (m ? m.label : this.model))
  }

  // Fill the conversation dropdown from the on-disk sessions for this project (recent first),
  // plus a "New conversation" entry. Keeps the current session selected.
  async populateSessions() {
    const ss = this.get('#sessionSelect')
    if (!ss) return
    let sessions = []
    try {
      sessions = (await ClaudeSessions.discoverSessions())
        .filter(s => (s.path || '').includes('lively4-core'))
        .slice(0, 20)
    } catch (e) { /* ignore */ }
    const cur = this.claudeSessionId
    const mk = (val, text) => { const o = document.createElement('option'); o.value = val; o.textContent = text; return o }
    ss.textContent = ''
    ss.appendChild(mk('__new__', '＋ New conversation'))
    if (cur && !sessions.some(s => s.sessionId === cur)) ss.appendChild(mk(cur, cur.slice(0, 8) + ' · current'))
    sessions.forEach(s => ss.appendChild(mk(s.sessionId, s.sessionId.slice(0, 8) + ' · ' + this.relTime(s.modified))))
    ss.value = cur || '__new__'
  }

  relTime(iso) {
    const t = new Date(iso).getTime()
    if (isNaN(t)) return ''
    const s = Math.max(0, (Date.now() - t) / 1000)
    if (s < 60) return 'just now'
    if (s < 3600) return Math.floor(s / 60) + 'm ago'
    if (s < 86400) return Math.floor(s / 3600) + 'h ago'
    return Math.floor(s / 86400) + 'd ago'
  }

  async onSessionSelect() {
    const ss = this.get('#sessionSelect')
    if (!ss) return
    if (ss.value === '__new__') { this.onNewSessionButton(); return }
    this.claudeSessionId = ss.value
    localStorage.setItem(LivelyVoiceCompose.SESSION_KEY, this.claudeSessionId)
    this._sessionPath = null; this._sessionFile = null
    this.setStatus('')
    await this.loadHistory({ stick: true })
  }

  disconnectedCallback() {
    // Closing the dock must not leave the mic / SpeechRecognition listening.
    this.classList.remove('recording')
    if (this.capture) this.capture.abort()
    this.stopStreaming()
    if (this.history) { this.history.destroy(); this.history = null }
  }

  get statusEl() { return this.get('#status') }
  get draftEl() { return this.get('#draft') }
  get isRecording() { return this.classList.contains('recording') }

  // Wire the editable draft: type directly; Enter sends, Shift+Enter is a newline. Idempotent,
  // and re-runnable once the template is stamped in (initialize can run before that).
  setupDraft() {
    const el = this.draftEl
    if (!el || el._wired) return
    el._wired = true
    el.addEventListener('keydown', evt => {
      if (evt.key === 'Enter' && !evt.shiftKey) { evt.preventDefault(); this.sendToClaude() }
    })
    el.addEventListener('input', () => { this._draft = el.textContent })
    if (this._draft) el.textContent = this._draft   // restore across reloads
  }

  draftText() { return (this.draftEl && this.draftEl.textContent || '').trim() }
  setDraft(text) {
    this._draft = text || ''
    const el = this.draftEl
    if (el) el.textContent = this._draft
  }
  scrollDraftToEnd() { const el = this.draftEl; if (el) el.scrollTop = el.scrollHeight }

  // ---- voice: dictate into the draft (appends to whatever is already there) ----
  async onRecordButton() {
    if (this.isRecording) await this.stopRecording()
    else await this.startRecording()
  }

  async startRecording() {
    if (!VoiceCapture.available) {
      lively.warn(VoiceCapture.unavailableReason)
      this.setStatus('no backend')
      return
    }
    this.setupDraft()
    this._draftBase = this.draftText()
    if (this._draftBase && !/\s$/.test(this._draftBase)) this._draftBase += ' '
    this.classList.add('recording')
    this.setStatus('listening…')
    await this.capture.start()
  }

  dictateInterim(text) {
    if (!this.isRecording) return
    this.setDraft((this._draftBase || '') + (text || ''))
    this.scrollDraftToEnd()
  }

  async stopRecording() {
    this.classList.remove('recording')
    this.setStatus('transcribing…')
    const { text } = await this.capture.stop()
    if (text) { this.setDraft((this._draftBase || '') + this.clean(text)); this.scrollDraftToEnd() }
    this.setStatus()
    if (this.draftEl) this.draftEl.focus()
  }

  // whisper inserts \n at segment boundaries; collapse for a clean single-line utterance.
  clean(text) { return text.replace(/\s*\n\s*/g, ' ').trim() }

  setStatus(msg) { if (this.statusEl) this.statusEl.textContent = msg !== undefined ? msg : '' }

  // ---- send: one headless claude -p turn ----
  onClearButton() { this.setDraft(''); if (this.draftEl) this.draftEl.focus() }

  async onSendButton() { await this.sendToClaude() }

  async sendToClaude() {
    if (this._sending) return
    if (this.isRecording) await this.stopRecording()
    const text = this.draftText()
    if (!text) { lively.warn('Nothing to send'); return }

    this._sending = true
    this.setDraft('')                              // clear immediately; the turn is in flight
    this.setStatus('claude is working…')

    const isFirst = !this.claudeSessionId
    const sid = this.claudeSessionId || crypto.randomUUID()
    this.claudeSessionId = sid
    localStorage.setItem(LivelyVoiceCompose.SESSION_KEY, sid)

    // Echo the prompt instantly, then stream the session JSONL as Claude writes it so a long
    // agentic turn surfaces its messages/tools live instead of only at the end.
    this._pendingUserText = text
    this.showOptimisticEcho()
    this.startStreaming()

    try {
      const receipt = await this.runClaudeTurn(text, sid, isFirst)
      this.setStatus(receipt.is_error ? 'claude error' : `done · $${(receipt.total_cost_usd || 0).toFixed(3)}`)
    } catch (e) {
      this.setDraft(text)                          // restore the draft so nothing is lost
      this.setStatus('send failed: ' + (e.message || '').slice(0, 60))
    } finally {
      this._sending = false
      this.stopStreaming()
      this._pendingUserText = null
      await this.loadHistory({ stick: true })      // authoritative final reload
      this.populateSessions()                      // a first turn just created a new session
    }
  }

  // Poll the JSONL while a turn is in flight. The server runs terminal commands concurrently,
  // so this streams in alongside the (long-held) `claude -p` run without blocking it.
  startStreaming() {
    this.stopStreaming()
    this._streamTimer = setInterval(() => {
      if (!this._sending) return
      this.loadHistory({ stick: false, discover: false }).catch(() => {})
    }, 1200)
  }
  stopStreaming() {
    if (this._streamTimer) { clearInterval(this._streamTimer); this._streamTimer = null }
  }

  // Optimistic bubble: append the just-sent prompt until the JSONL actually contains it (Claude
  // writes the user turn near the start), then the real one takes over and this stops adding.
  appendPendingUser(items) {
    const p = this._pendingUserText
    if (!p) return
    const pt = p.trim()
    if (items.some(it => it.kind === 'user' && (it.text || '').trim() === pt)) return
    items.push({ kind: 'user', text: p, key: 'pending-user' })
  }

  // Append the just-sent prompt to what's on screen, synchronously — no session-file read, so
  // the echo is instant. The streaming polls then reconcile it against the JSONL as it lands.
  showOptimisticEcho() {
    if (!this.ensureHistory()) return
    const items = this.history.getItems().filter(it => it.kind !== 'empty')
    this.appendPendingUser(items)
    this.history.setItems(items, { stick: true })
  }

  async runClaudeTurn(text, sid, isFirst) {
    const terminal = new Terminal({ url: lively4url, cwd: '/' + this.project })
    const b64 = btoa(unescape(encodeURIComponent(text)))
    const sessionFlag = isFirst ? `--session-id ${sid}` : `--resume ${sid}`
    const modelFlag = this.model ? `--model ${this.model}` : ''
    const tmp = '/tmp/lively-voice-prompt.txt'
    // Load ONLY the lively4 MCP (strict), dropping the unrelated Google MCP servers. That keeps
    // the tool count low enough that the lively4 tools load directly instead of behind a
    // ToolSearch hop (measured ~3x faster per turn), while every built-in tool stays available.
    let port = 9005; try { port = new URL(lively4url).port || 9005 } catch (e) { /* keep default */ }
    const mcpB64 = btoa(JSON.stringify({ mcpServers: { lively4: { type: 'http', url: `http://127.0.0.1:${port}/_mcp/message` } } }))
    const mcpTmp = '/tmp/lively-voice-mcp.json'
    // One `sh -c` so pipes/redirects/paths stay POSIX even when the server execs via cmd.exe.
    // The prompt goes in over stdin (base64 → temp file) so arbitrary text needs no escaping.
    const cmd = `sh -c "cd ${this.project} && echo ${mcpB64} | base64 --decode > ${mcpTmp} && echo ${b64} | base64 --decode > ${tmp} && ` +
      `claude -p --output-format json --permission-mode ${this.permissionMode} ${modelFlag} ` +
      `--strict-mcp-config --mcp-config ${mcpTmp} ${sessionFlag} < ${tmp}"`
    const res = await terminal.run(cmd)
    let receipt = null
    try { receipt = JSON.parse(res.stdout) } catch (e) { /* fall through */ }
    if (!receipt) throw new Error((res.stderr || res.stdout || 'no response from claude').slice(0, 500))
    return receipt
  }

  // ---- conversation history (loaded from the session JSONL, tail-paged, virtualized) ----
  async loadHistory({ stick = true, discover = true } = {}) {
    if (!this.ensureHistory()) {           // template not stamped in yet — retry shortly
      setTimeout(() => this.loadHistory({ stick, discover }), 50)
      return
    }
    if (this._loadingHistory) return       // don't let overlapping polls stack up
    this._loadingHistory = true
    try {
      // discoverSessions() is a filesystem find (slow) — resolve the path once, then let the
      // streaming polls reuse it (they only wc -l + sed, which is fast). discover:false skips
      // the find unless we don't have a path yet (e.g. a brand-new session's file just appeared).
      if (discover || !this._sessionPath) {
        let file
        if (this.claudeSessionId) {
          try { file = (await ClaudeSessions.discoverSessions()).find(s => s.sessionId === this.claudeSessionId) } catch (e) { /* ignore */ }
        }
        if (!file) {                       // no JSONL yet (e.g. first turn just started)
          this._sessionPath = null
          this._sessionFile = null
          this._sessionLines = 0
          const items = []
          this.appendPendingUser(items)
          if (this.history) this.history.setItems(items.length ? items : [{ kind: 'empty', key: 'empty' }], { stick })
          this.updateSessionTag()
          return
        }
        this._sessionPath = file.path
        this._sessionFile = file
      }
      const path = this._sessionPath
      const total = await ClaudeSessions.sessionLineCount(path)
      const from = Math.max(1, total - LivelyVoiceCompose.PAGE + 1)
      const raw = await ClaudeSessions.loadSessionLineRange(path, from, total)
      if (!this.history) return                    // dock closed while loading
      this._sessionLines = total
      this._loadedFrom = from
      const items = this.buildChatItems(ClaudeConversation.parseMessages(raw))
      this.appendPendingUser(items)
      const leadingPx = (from - 1) * LivelyVoiceCompose.PER_LINE_EST
      this.history.setItems(items.length ? items : [{ kind: 'empty', key: 'empty' }], { stick, leadingPx })
      this.updateSessionTag(this._sessionFile)
    } finally {
      this._loadingHistory = false
    }
  }

  async onLoadOlder() {
    if (this._loadingOlder || !this._sessionPath || !this._loadedFrom || this._loadedFrom <= 1) return
    this._loadingOlder = true
    try {
      const to = this._loadedFrom - 1
      const from = Math.max(1, to - LivelyVoiceCompose.PAGE + 1)
      const raw = await ClaudeSessions.loadSessionLineRange(this._sessionPath, from, to)
      if (!this.history) return                  // dock closed while loading
      const older = this.buildChatItems(ClaudeConversation.parseMessages(raw))
      this._loadedFrom = from
      const newLeadingPx = (from - 1) * LivelyVoiceCompose.PER_LINE_EST
      this.history.prepend(older, newLeadingPx)
    } finally {
      this._loadingOlder = false
    }
  }

  // Flatten typed session messages into chat bubbles: user text, assistant text, and one chip
  // per tool call. Tool results and thinking are omitted from the compact view.
  buildChatItems(typed) {
    const items = []
    for (const m of typed) {
      if (m.type === 'user') {
        if (m.raw && m.raw.toolUseResult) continue
        const text = m.getTextContent && m.getTextContent()
        if (text) items.push({ kind: 'user', text, key: m.uuid || ('u' + items.length) })
      } else if (m.type === 'assistant') {
        const text = m.getTextContent && m.getTextContent()
        if (text) items.push({ kind: 'assistant', text, key: (m.uuid || 'a' + items.length) + ':t' })
        if (m.hasToolCalls) {
          m.getToolCalls().forEach((tc, ix) => items.push({ kind: 'tool', tool: tc, key: (m.uuid || 'a' + items.length) + ':' + ix }))
        }
      }
    }
    return items
  }

  estimateItem(item) {
    if (item.kind === 'empty') return 60
    if (item.kind === 'tool') return 28
    const text = item.text || ''
    const lines = text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 30)), 0)
    return 20 + lines * 18
  }

  renderItem(item) {
    if (item.kind === 'empty') {
      return <div class="empty">Tap the mic and speak</div>
    }
    if (item.kind === 'user') {
      return <div class="turn user"><div class="bubble user">{item.text}</div></div>
    }
    if (item.kind === 'assistant') {
      return <div class="turn assistant"><div class="bubble assistant">{item.text}</div></div>
    }
    const { icon, name, detail } = this.toolLabel(item.tool)
    return <div class="turn tool"><span class="tool-chip" title={name}>{icon} {name}{detail ? ' · ' + detail : ''}</span></div>
  }

  toolLabel(tc) {
    const inp = (tc && tc.input) || {}
    const icons = { Edit: '✏️', MultiEdit: '✏️', Write: '💾', Read: '📖', Bash: '💻', Grep: '🔍', Glob: '🗂️' }
    const icon = icons[tc.name] || '🔧'
    const file = inp.file_path && inp.file_path.split(/[\\/]/).pop()
    const cmd = inp.command && (inp.command.length > 24 ? inp.command.slice(0, 24) + '…' : inp.command)
    return { icon, name: tc.name, detail: file || cmd || inp.pattern || '' }
  }

  updateSessionTag(file) {
    const tag = this.get('#session-tag')
    if (tag) tag.textContent = this._sessionLines ? `${this._sessionLines} msgs` : ''
    const ss = this.get('#sessionSelect')
    if (ss && this.claudeSessionId && [...ss.options].some(o => o.value === this.claudeSessionId)) {
      ss.value = this.claudeSessionId
    }
  }

  // ---- session controls ----
  async onOpenSessionButton() {
    if (!this.claudeSessionId) { lively.warn('No session yet'); return }
    const file = (await ClaudeSessions.discoverSessions()).find(s => s.sessionId === this.claudeSessionId)
    const viewer = await lively.openComponentInWindow('lively-claude-session')
    await viewer.loadAvailableSessions()
    if (file) await viewer.loadSession(file.path)
  }

  onNewSessionButton() {
    this.claudeSessionId = null
    localStorage.removeItem(LivelyVoiceCompose.SESSION_KEY)
    this._sessionPath = null
    this._sessionFile = null
    this._sessionLines = 0
    if (this.history) this.history.setItems([{ kind: 'empty', key: 'empty' }])
    const ss = this.get('#sessionSelect')
    if (ss) ss.value = '__new__'
    this.updateSessionTag()
    this.setStatus('new conversation')
  }

  livelyMigrate(other) {
    this._draft = other._draft || (other.draftText && other.draftText())
      || (other.messages && other.messages.map(m => m.text).join(' ')) || ''
    if (other.claudeSessionId) this.claudeSessionId = other.claudeSessionId
    if (other.project) this.project = other.project
    if (other.permissionMode) this.permissionMode = other.permissionMode
    if (other.model) this.model = other.model
    this.setupDraft()
    this.setupControls()
    if (this.history) this.loadHistory({ stick: true })
  }

  async livelyExample() {
    this.setDraft('add a method foo to this class')
  }
}
