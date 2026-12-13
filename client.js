/**
 * Live edits — Client half.
 *
 * Docks above the composer and mirrors the files the model is writing *right
 * now*. Nothing here is Host work: the dock subscribes to the bound Session's
 * event window, folds `assistant/live-chunk` tool-call argument deltas into
 * readable file previews, and renders the tail of the text as it streams in.
 *
 * The bundle is loaded by `window.__ModuleLoader__`, so this file must stay a
 * single self-contained classic script: no imports, no build step, only
 * `require('react')` plus the Client `ctx`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-live-edits',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    // ─── identity ────────────────────────────────────────────────────────
    const NS = 'dsh-live-edits'
    const SLOT = 'conversation.input.dock'
    const ENTRY = 'live-edits'
    const ORDER = 30

    // ─── tuning ──────────────────────────────────────────────────────────
    const MAX_RECORDS = 12
    const MAX_SEED = 6
    const TAIL_STREAM = 140
    const TAIL_IDLE = 320
    const MAX_CHARS = 160000
    const COMMIT_MS = 40
    const IDLE_RELEASE_MS = 60000
    const SEED_WINDOW = 600
    const MAX_STORES = 8
    const MUTE_LIMIT = 256
    const SETTINGS_KEY = 'dsh-live-edits:settings'
    // Quiet window that reads as "the turn is over": the writer stopped pushing
    // chunks. A tool result alone is not the end — narration and further writes
    // usually follow it.
    const AUTOCLOSE_QUIET_MS = 2500
    const DEFAULT_HEIGHT = 300
    const MIN_HEIGHT = 150
    const MAX_HEIGHT = 760

    /** Tools whose arguments describe a file being written. */
    const LIVE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

    // ─── dictionaries ────────────────────────────────────────────────────
    const DICT = {
      zh: {
        'title': '实时写入',
        'status.streaming': '写入中',
        'status.running': '执行中',
        'status.done': '已完成',
        'status.error': '失败',
        'status.idle': '待命',
        'count': '本次 {n} 次写入',
        'hidden': '向上还有 {n} 行，已折叠',
        'noPath': '解析路径中…',
        'emptyHint': '暂无写入。AI 一动手，这里会实时显示它正在敲的代码。',
        'expand': '展开',
        'collapse': '折叠',
        'follow': '跟随光标',
        'unfollow': '已暂停跟随',
        'clear': '清除',
        'waiting': '等待参数…',
        'settings': '设置',
        'autoExpand': '写入时自动展开',
        'autoCollapse': '写完后自动收起',
        'settingsHint': '只影响这个面板，按浏览器记住。',
        'resize': '拖动调整高度',
      },
      en: {
        'title': 'Live edits',
        'status.streaming': 'writing',
        'status.running': 'running',
        'status.done': 'done',
        'status.error': 'failed',
        'status.idle': 'idle',
        'count': '{n} writes this session',
        'hidden': '{n} more lines above',
        'noPath': 'resolving path…',
        'emptyHint': 'Nothing yet. The moment the assistant starts writing, the file streams here.',
        'expand': 'Expand',
        'collapse': 'Collapse',
        'follow': 'following',
        'unfollow': 'paused',
        'clear': 'Clear',
        'waiting': 'waiting for arguments…',
        'settings': 'Settings',
        'autoExpand': 'Expand while writing',
        'autoCollapse': 'Collapse when finished',
        'settingsHint': 'Panel-only, remembered in this browser.',
        'resize': 'Drag to resize',
      },
    }

    /** Resolve the dictionary for the shell language without assuming a locale service. */
    function currentLanguage() {
      try {
        if (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) return 'zh'
        if (typeof document !== 'undefined' && document.documentElement) {
          if (/^zh/i.test(document.documentElement.lang || '')) return 'zh'
        }
      } catch (error) { /* a missing globals context is not a failure */ }
      return 'zh'
    }

    // ─── settings ────────────────────────────────────────────────────────
    const DEFAULT_SETTINGS = { autoExpand: true, autoCollapse: false, height: DEFAULT_HEIGHT }

    function clampHeight(value) {
      if (typeof value !== 'number' || !isFinite(value)) return DEFAULT_HEIGHT
      return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(value)))
    }

    /** Read the panel preferences; a missing or broken store falls back to defaults. */
    function loadSettings() {
      try {
        const raw = window.localStorage.getItem(SETTINGS_KEY)
        const next = Object.assign({}, DEFAULT_SETTINGS)
        if (typeof raw !== 'string' || raw === '') return next
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return next
        if (typeof parsed.autoExpand === 'boolean') next.autoExpand = parsed.autoExpand
        if (typeof parsed.autoCollapse === 'boolean') next.autoCollapse = parsed.autoCollapse
        if (typeof parsed.height === 'number') next.height = clampHeight(parsed.height)
        return next
      } catch (error) {
        return Object.assign({}, DEFAULT_SETTINGS)
      }
    }

    function saveSettings(settings) {
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
      } catch (error) { /* private mode or a stubbed window: keep the in-memory value */ }
    }

    /**
     * Build a translate function from the slot's locale seat, falling back to
     * the bundled dictionary when the seat is absent or a key is missing.
     */
    function translator(seat) {
      const language = currentLanguage()
      const local = DICT[language] !== undefined ? DICT[language] : DICT.zh
      return function translate(key, vars) {
        let text
        if (typeof seat === 'function') {
          try { text = seat(key) } catch (error) { text = undefined }
        }
        if (typeof text !== 'string' || text === '' || text === key) {
          text = local[key] !== undefined ? local[key] : DICT.zh[key]
        }
        if (text === undefined) text = key
        if (vars !== undefined && vars !== null) {
          for (const name of Object.keys(vars)) text = text.split('{' + name + '}').join(String(vars[name]))
        }
        return text
      }
    }

    // ─── tolerant argument scanning ──────────────────────────────────────
    // While a tool call streams, its arguments are a half-written JSON object.
    // `JSON.parse` throws until the final brace arrives, so the preview needs a
    // scanner that returns every string field whose value is at least partly
    // present, honouring JSON escapes as it goes.

    function decodeEscape(raw, index) {
      const next = raw.charAt(index)
      switch (next) {
        case '"': return { text: '"', index: index + 1 }
        case '\\': return { text: '\\', index: index + 1 }
        case '/': return { text: '/', index: index + 1 }
        case 'b': return { text: '\b', index: index + 1 }
        case 'f': return { text: '\f', index: index + 1 }
        case 'n': return { text: '\n', index: index + 1 }
        case 'r': return { text: '\r', index: index + 1 }
        case 't': return { text: '\t', index: index + 1 }
        case 'u': {
          const hex = raw.slice(index + 1, index + 5)
          if (hex.length < 4) return { text: '', index: raw.length }
          const code = parseInt(hex, 16)
          if (!Number.isFinite(code)) return { text: '', index: index + 5 }
          return { text: String.fromCharCode(code), index: index + 5 }
        }
        default: return { text: next, index: index + 1 }
      }
    }

    /** Read one JSON string body starting right after its opening quote. */
    function readString(raw, start) {
      let text = ''
      let index = start
      while (index < raw.length) {
        const char = raw.charAt(index)
        if (char === '\\') {
          const decoded = decodeEscape(raw, index + 1)
          text += decoded.text
          index = decoded.index
          continue
        }
        if (char === '"') return { text, end: index + 1 }
        text += char
        index += 1
      }
      return { text, end: raw.length }
    }

    /** Extract every string-valued field from a (possibly truncated) JSON object. */
    function scanFields(raw) {
      const fields = Object.create(null)
      if (typeof raw !== 'string' || raw === '') return fields
      const pattern = /"((?:[^"\\]|\\.)*)"\s*:\s*"/g
      let match = pattern.exec(raw)
      let guard = 0
      while (match !== null && guard < 4000) {
        guard += 1
        const key = match[1].replace(/\\(.)/g, '$1')
        const value = readString(raw, pattern.lastIndex)
        fields[key] = value.text
        pattern.lastIndex = Math.max(pattern.lastIndex, value.end)
        match = pattern.exec(raw)
      }
      return fields
    }

    function parseJson(raw) {
      try {
        const value = JSON.parse(raw)
        return value !== null && typeof value === 'object' ? value : undefined
      } catch (error) {
        return undefined
      }
    }

    function asText(value) {
      return typeof value === 'string' ? value : ''
    }

    function firstPatchPath(text) {
      if (typeof text !== 'string') return ''
      const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(text)
      return match === null ? '' : match[1].trim()
    }

    // ─── tool-call shaping ───────────────────────────────────────────────

    /**
     * Translate one tool call's arguments into the shape the viewer renders.
     * Returns `undefined` for commands that do not write file content.
     */
    function shapeOf(name, fields) {
      switch (name) {
        case 'write':
          return { kind: 'write', path: asText(fields.file_path), text: asText(fields.content) }
        case 'edit':
          return {
            kind: 'edit',
            path: asText(fields.file_path),
            oldText: asText(fields.old_string),
            newText: asText(fields.new_string),
          }
        case 'apply_patch': {
          const text = asText(fields.input)
          return { kind: 'patch', path: firstPatchPath(text), text }
        }
        case 'str_replace_editor': {
          const command = asText(fields.command)
          const path = asText(fields.path)
          if (command === 'create') return { kind: 'write', path, text: asText(fields.file_text) }
          if (command === 'str_replace') {
            return { kind: 'edit', path, oldText: asText(fields.old_str), newText: asText(fields.new_str) }
          }
          if (command === 'insert') return { kind: 'edit', path, oldText: '', newText: asText(fields.new_str) }
          return undefined
        }
        default:
          return undefined
      }
    }

    // ─── rendering rows ──────────────────────────────────────────────────

    function patchLines(text) {
      const rows = []
      if (typeof text !== 'string' || text === '') return rows
      for (const line of text.split('\n')) {
        if (line === '') continue
        if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) continue
        if (/^\*\*\* (?:Add|Update|Delete) File: /.test(line) || line.startsWith('*** Move to:')) {
          rows.push({ mark: 'h', text: line })
          continue
        }
        if (line.startsWith('@@')) { rows.push({ mark: 'h', text: line }); continue }
        if (line.startsWith('+')) { rows.push({ mark: '+', text: line.slice(1) }); continue }
        if (line.startsWith('-')) { rows.push({ mark: '-', text: line.slice(1) }); continue }
        if (line.startsWith(' ')) { rows.push({ mark: ' ', text: line.slice(1) }); continue }
        rows.push({ mark: ' ', text: line })
      }
      return rows
    }

    function tailRows(rows, limit) {
      if (rows.length <= limit) return { rows, hidden: 0 }
      return { rows: rows.slice(rows.length - limit), hidden: rows.length - limit }
    }

    /** Build the visible rows for one record; only the tail is kept. */
    function buildLines(record, limit) {
      const shape = record !== undefined ? record.shape : undefined
      if (shape === undefined) return { rows: [], hidden: 0 }
      if (shape.kind === 'write') {
        const source = asText(shape.text)
        const clipped = source.length > MAX_CHARS ? source.slice(source.length - MAX_CHARS) : source
        const lines = clipped.split('\n')
        const start = Math.max(0, lines.length - limit)
        const rows = []
        for (let index = start; index < lines.length; index += 1) {
          rows.push({ mark: ' ', no: index + 1, text: lines[index] })
        }
        return { rows, hidden: start }
      }
      if (shape.kind === 'edit') {
        const rows = []
        const oldText = asText(shape.oldText)
        const newText = asText(shape.newText)
        if (oldText !== '') for (const line of oldText.split('\n')) rows.push({ mark: '-', text: line })
        if (newText !== '') for (const line of newText.split('\n')) rows.push({ mark: '+', text: line })
        return tailRows(rows, limit)
      }
      return tailRows(patchLines(asText(shape.text)), limit)
    }

    function baseName(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.split(/[\\/]/)
      return parts.length === 0 ? path : parts[parts.length - 1]
    }

    /**
     * One file can arrive spelled `F:\a\b.py`, `f:/a/b.py` or with a doubled
     * separator across separate tool calls. Collapse those into one tab.
     */
    function pathKey(path) {
      return String(path).replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase()
    }

    // ─── palette ─────────────────────────────────────────────────────────
    const STATUS_COLOR = {
      idle: 'var(--dsw-alias-label-tertiary, #8a8f98)',
      streaming: 'var(--dsw-alias-state-business-primary, #2f7df6)',
      running: 'var(--dsw-alias-state-business-primary, #2f7df6)',
      done: 'var(--dsw-alias-state-success-primary, #1aa251)',
      error: 'var(--dsw-alias-state-error-primary, #d9363e)',
    }

    const ROW_BACKGROUND = {
      '+': 'var(--dsw-alias-file-diff-added-gutter, rgba(1, 162, 65, .10))',
      '-': 'var(--dsw-alias-file-diff-deleted-gutter, rgba(186, 39, 35, .10))',
      'h': 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, .04))',
    }

    const MARK_COLOR = {
      '+': 'var(--dsw-alias-file-diff-added-marker, #01a241)',
      '-': 'var(--dsw-alias-file-diff-deleted-marker, #ba2723)',
      'h': 'var(--dsw-alias-label-tertiary, #8a8f98)',
      ' ': 'transparent',
    }

    const MONO = 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)'

    const ROOT_STYLE = {
      boxSizing: 'border-box',
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      flex: 'none',
      margin: '0 auto',
      width: '100%',
      maxWidth: 'calc(var(--dsh-composer-card-max-width, 860px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
      border: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, .08))',
      borderRadius: 'var(--dsw-radius-lg, 12px)',
      background: 'var(--dsw-specific-menu, #fff)',
      boxShadow: 'var(--dsw-elevation-panel, 0 6px 20px rgba(0, 0, 0, .08))',
      backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
      overflow: 'hidden',
      fontFamily: 'var(--dsw-font-family, inherit)',
      color: 'var(--dsw-alias-label-primary, #1f2329)',
    }

    const HEAD_STYLE = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      minHeight: '30px',
      padding: '4px 10px',
    }

    const TITLE_BTN_STYLE = {
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      minWidth: '0',
      padding: '0',
      border: 'none',
      background: 'transparent',
      cursor: 'pointer',
      color: 'inherit',
      font: 'inherit',
      textAlign: 'left',
    }

    const MUTED_STYLE = {
      flex: 'none',
      fontSize: '12px',
      lineHeight: '20px',
      color: 'var(--dsw-alias-label-tertiary, #8a8f98)',
      whiteSpace: 'nowrap',
    }

    const PATH_STYLE = {
      flex: '0 1 auto',
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      fontSize: '12px',
      lineHeight: '20px',
      fontFamily: MONO,
      color: 'var(--dsw-alias-label-secondary, #4b5563)',
    }

    const CODE_STYLE = {
      flex: '1 1 auto',
      minHeight: '0',
      overflow: 'auto',
      overscrollBehavior: 'contain',
      borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, .06))',
      background: 'var(--dsw-alias-markdown-code-block, #f7f8fa)',
      fontFamily: MONO,
      fontSize: '12px',
      lineHeight: '18px',
      padding: '4px 0',
    }

    const GUTTER_STYLE = {
      flex: 'none',
      width: '34px',
      paddingRight: '8px',
      textAlign: 'right',
      color: 'var(--dsw-alias-label-caption, #a0a6b0)',
      userSelect: 'none',
      fontVariantNumeric: 'tabular-nums',
    }

    const MARK_STYLE = {
      flex: 'none',
      width: '12px',
      textAlign: 'center',
      userSelect: 'none',
      fontWeight: '600',
    }

    const LINE_STYLE = {
      flex: '0 0 auto',
      whiteSpace: 'pre',
      paddingRight: '12px',
    }

    const TABS_STYLE = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: '4px',
      padding: '0 10px 4px',
      overflow: 'hidden',
      whiteSpace: 'nowrap',
      minHeight: '20px',
    }

    const FOOT_STYLE = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '2px 10px 6px',
      fontSize: '11px',
      lineHeight: '16px',
      color: 'var(--dsw-alias-label-tertiary, #8a8f98)',
    }

    const EMPTY_STYLE = {
      padding: '6px 12px 10px',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary, #8a8f98)',
    }

    const SETTINGS_STYLE = {
      position: 'absolute',
      top: '30px',
      left: '0',
      right: '0',
      zIndex: '3',
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      padding: '8px 12px 10px',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary, #4b5159)',
      background: 'var(--dsw-alias-bg-elevated, var(--dsw-specific-menu, #fff))',
      borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, .08))',
      boxShadow: '0 8px 18px -12px rgba(0, 0, 0, .35)',
      backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
    }

    const RESIZE_STYLE = {
      position: 'absolute',
      top: '0',
      left: '0',
      right: '0',
      height: '6px',
      cursor: 'ns-resize',
      zIndex: '4',
      touchAction: 'none',
    }

    const SETTING_ROW_STYLE = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      cursor: 'pointer',
      userSelect: 'none',
    }

    const CSS = [
      '.lc-root .lc-chip{flex:none;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'padding:1px 8px;border:1px solid transparent;border-radius:999px;background:transparent;',
      'font-size:11px;line-height:18px;font-family:' + MONO + ';cursor:pointer;',
      'color:var(--dsw-alias-label-tertiary,#8a8f98);}',
      '.lc-root .lc-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));}',
      '.lc-root .lc-chip[data-active="true"]{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.06));',
      'border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.1));color:var(--dsw-alias-label-primary,#1f2329);}',
      '.lc-root .lc-icon{flex:none;display:grid;place-items:center;width:20px;height:20px;padding:0;',
      'border:none;border-radius:6px;background:transparent;cursor:pointer;',
      'color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:1;}',
      '.lc-root .lc-icon:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));}',
      '.lc-root .lc-clear{flex:none;padding:1px 8px;border:1px solid transparent;border-radius:999px;',
      'background:transparent;cursor:pointer;font-size:11px;line-height:18px;font-family:' + MONO + ';',
      'color:var(--dsw-alias-label-tertiary,#8a8f98);}',
      '.lc-root .lc-clear:hover{color:var(--dsw-alias-label-primary,#1f2329);',
      'background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));',
      'border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.1));}',
      '.lc-root .lc-code::-webkit-scrollbar{width:8px;height:8px;}',
      '.lc-root .lc-code::-webkit-scrollbar-thumb{border-radius:999px;',
      'background:var(--dsw-alias-scrollbar-bg-l2,rgba(0,0,0,.16));}',
      '.lc-root .lc-code::-webkit-scrollbar-thumb:hover{',
      'background:var(--dsw-alias-scrollbar-hover-l2,rgba(0,0,0,.3));}',
      '.lc-root .lc-settings{border-top:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.06));}',
      '.lc-root .lc-switch{flex:none;accent-color:var(--dsw-alias-brand-primary,#4d6bfe);',
      'margin:0 2px 0 0;width:15px;height:15px;cursor:pointer;}',
      '.lc-root .lc-setting-hint{font-size:11px;line-height:16px;',
      'color:var(--dsw-alias-label-tertiary,#8a8f98);}',
      '.lc-root .lc-resize::after{content:"";position:absolute;left:50%;top:2px;width:32px;height:2px;',
      'margin-left:-16px;border-radius:999px;background:var(--dsw-alias-border-l3,rgba(0,0,0,.14));',
      'opacity:0;transition:opacity .12s ease;}',
      '.lc-root .lc-resize:hover::after{opacity:1;}',
      '.lc-root .lc-resize:hover{background:linear-gradient(to bottom,',
      'var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04)),transparent);}',
    ].join('')

    // ─── store ───────────────────────────────────────────────────────────
    const stores = new Map()
    let pluginCtx

    function createStore(ctx, sessionId) {
      const records = []
      const byKey = new Map()
      const starts = new Map()
      // Attempts the user cleared: their remaining deltas must not resurrect a
      // half-parsed preview out of an empty panel.
      const muted = new Set()
      const listeners = new Set()

      let snapshot
      let pending = false
      let timer
      let idleTimer
      let lastRevision = -1
      let unsubscribe
      let reference
      let disposed = false
      let seeding = false
      let activeKey
      let version = 0
      let updatedAt = 0

      function stamp() {
        return Date.now()
      }

      function commit() {
        pending = false
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (disposed) return
        version += 1
        updatedAt = Date.now()
        snapshot = { version, records: records.slice(), activeKey, updatedAt }
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (error) { /* one broken listener must not stall the fold */ }
        }
      }

      function schedule() {
        if (disposed || pending || seeding) return
        pending = true
        timer = setTimeout(commit, COMMIT_MS)
      }

      function upsert(key, seed) {
        const existing = byKey.get(key)
        if (existing !== undefined) return existing
        const record = Object.assign({ key, status: 'streaming', chars: 0, path: '' }, seed)
        byKey.set(key, record)
        records.push(record)
        while (records.length > MAX_RECORDS) {
          const dropped = records.shift()
          byKey.delete(dropped.key)
        }
        activeKey = key
        return record
      }

      function applyShape(record, raw, complete) {
        const fields = complete ? (parseJson(raw) || scanFields(raw)) : scanFields(raw)
        const shape = shapeOf(record.name, fields)
        if (shape === undefined) return false
        record.shape = shape
        if (shape.path !== '') record.path = shape.path
        record.chars = asText(shape.text).length + asText(shape.oldText).length + asText(shape.newText).length
        return true
      }

      function acceptChunk(data) {
        const chunk = data !== undefined && data !== null ? data.chunk : undefined
        if (chunk === undefined || chunk === null) return
        if (chunk.type === 'finish') pruneMuted(data.attemptId)
        if (data.attemptId !== undefined && data.attemptId !== null && muted.has(data.attemptId)) return
        const slotKey = String(data.attemptId) + ':' + String(chunk.index)

        if (chunk.type === 'tool-call-delta') {
          let slot = starts.get(slotKey)
          if (slot === undefined) { slot = { name: '', id: '', args: '' }; starts.set(slotKey, slot) }
          if (typeof chunk.name === 'string' && chunk.name !== '') slot.name = chunk.name
          if (chunk.id !== undefined && chunk.id !== null && String(chunk.id) !== '') slot.id = String(chunk.id)
          slot.args += typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
          if (!LIVE_TOOLS.has(slot.name)) return
          const key = slot.id !== '' ? slot.id : slotKey
          const record = upsert(key, {
            name: slot.name,
            status: 'streaming',
            attemptId: data.attemptId,
            turn: data.turn,
            step: data.step,
            time: stamp(),
          })
          if (applyShape(record, slot.args, false)) schedule()
          return
        }

        if (chunk.type === 'block-end') {
          const slot = starts.get(slotKey)
          starts.delete(slotKey)
          const block = chunk.block
          if (block === undefined || block === null || block.type !== 'tool-call') return
          if (!LIVE_TOOLS.has(block.name)) return
          const raw = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments || {})
          const fallback = slot !== undefined && slot.id !== '' ? slot.id : slotKey
          const key = block.id !== undefined && block.id !== null ? String(block.id) : fallback
          const record = upsert(key, {
            name: block.name,
            status: 'running',
            attemptId: data.attemptId,
            turn: data.turn,
            step: data.step,
            time: stamp(),
          })
          record.name = block.name
          if (applyShape(record, raw, true)) {
            record.status = 'running'
            schedule()
          }
          return
        }

        if (chunk.type === 'finish') {
          const prefix = String(data.attemptId) + ':'
          for (const key of Array.from(starts.keys())) {
            if (key.startsWith(prefix)) starts.delete(key)
          }
          schedule()
        }
      }

      function acceptEvent(event, historical) {
        if (event === undefined || event === null) return

        if (event.type === 'tool/call') {
          const data = event.data || {}
          if (!LIVE_TOOLS.has(data.name)) return
          const key = String(data.callId)
          const record = upsert(key, {
            name: data.name,
            status: historical ? 'done' : 'running',
            turn: data.turn,
            step: data.step,
            time: event.time !== undefined ? event.time : stamp(),
          })
          record.name = data.name
          record.turn = data.turn
          record.step = data.step
          const raw = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || {})
          if (applyShape(record, raw, true)) {
            record.status = historical ? 'done' : 'running'
            schedule()
          }
          return
        }

        if (event.type === 'tool/result') {
          const data = event.data || {}
          const source = data.message !== undefined && data.message !== null ? data.message.source : undefined
          const callId = source !== undefined && source !== null ? source.callId : undefined
          if (callId === undefined || callId === null) return
          const record = byKey.get(String(callId))
          if (record === undefined) return
          const failed = data.error !== undefined && data.error !== null && data.error !== false
          record.status = failed ? 'error' : 'done'
          schedule()
        }
      }

      function acceptEntry(entry, historical) {
        if (entry === undefined || entry === null) return
        if (entry.type === 'transient') {
          const event = entry.event
          if (event !== undefined && event !== null && event.type === 'assistant/live-chunk') acceptChunk(event.data)
          return
        }
        if (entry.type === 'event') acceptEvent(entry.event, historical)
      }

      function settleAttempt(attemptId) {
        let touched = false
        for (const record of records) {
          if (record.attemptId === attemptId && record.status === 'streaming') {
            record.status = 'done'
            touched = true
          }
        }
        if (touched) schedule()
      }

      function onChange(window) {
        if (window === undefined || window === null) return
        const revision = typeof window.revision === 'number' ? window.revision : lastRevision + 1
        if (revision <= lastRevision) return
        lastRevision = revision
        const change = window.change
        if (change === undefined || change === null) return
        if (change.kind === 'append' && Array.isArray(change.entries)) {
          for (const entry of change.entries) acceptEntry(entry, false)
          schedule()
          return
        }
        if (change.kind === 'settle-assistant') settleAttempt(change.attemptId)
      }

      function seed(window) {
        lastRevision = typeof window.revision === 'number' ? window.revision : 0
        const entries = window.entries
        if (!Array.isArray(entries)) return
        seeding = true
        try {
          const from = Math.max(0, entries.length - SEED_WINDOW)
          for (let index = from; index < entries.length; index += 1) acceptEntry(entries[index], true)
        } finally {
          seeding = false
        }
        while (records.length > MAX_SEED) {
          const dropped = records.shift()
          byKey.delete(dropped.key)
        }
        if (records.length > 0) activeKey = records[records.length - 1].key
      }

      function attach() {
        if (disposed || reference !== undefined) return
        const sessions = ctx !== undefined && ctx !== null ? ctx.sessions : undefined
        if (sessions === undefined || sessions === null || typeof sessions.retain !== 'function') return
        let ref
        try {
          ref = sessions.retain(sessionId, { source: 'liveCode' })
        } catch (error) {
          return
        }
        if (ref === undefined || ref === null) return
        reference = ref
        let ready
        try {
          ready = ref.ready !== undefined && ref.ready !== null ? Promise.resolve(ref.ready) : Promise.resolve(ref.binding)
        } catch (error) {
          ready = Promise.reject(error)
        }
        Promise.resolve(ready).then(function (binding) {
          if (disposed || reference !== ref) return
          if (binding === undefined || binding === null) return
          const source = binding.eventSource
          if (source === undefined || source === null || typeof source.getSnapshot !== 'function') return
          const initial = source.getSnapshot()
          if (initial !== undefined && initial !== null) seed(initial)
          commit()
          unsubscribe = source.subscribe(function () { onChange(source.getSnapshot()) })
          onChange(source.getSnapshot())
        }).catch(function () { /* a failed open only leaves the dock empty */ })
      }

      function detach() {
        if (unsubscribe !== undefined) {
          try { unsubscribe() } catch (error) { /* already stopped */ }
          unsubscribe = undefined
        }
        if (reference !== undefined) {
          try { reference.release() } catch (error) { /* already released */ }
          reference = undefined
        }
        lastRevision = -1
        starts.clear()
      }

      function subscribe(listener) {
        if (disposed) return function () {}
        listeners.add(listener)
        if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined }
        attach()
        return function () {
          listeners.delete(listener)
          if (listeners.size > 0 || disposed) return
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          idleTimer = setTimeout(function () {
            idleTimer = undefined
            if (listeners.size === 0) detach()
          }, IDLE_RELEASE_MS)
        }
      }

      function getSnapshot() {
        if (snapshot === undefined) snapshot = { version: 0, records: [], activeKey: undefined, updatedAt: 0 }
        return snapshot
      }

      function focus(key) {
        if (!byKey.has(key) || activeKey === key) return
        activeKey = key
        commit()
      }

      /**
       * Forget everything on display — the manual "clear" affordance. The
       * attempt that is still streaming is muted so its tail cannot rebuild a
       * truncated preview a second later.
       */
      function clear() {
        if (records.length === 0) return
        if (muted.size > MUTE_LIMIT) muted.clear()
        for (const record of records) {
          if (record.attemptId !== undefined && record.attemptId !== null) muted.add(record.attemptId)
        }
        records.length = 0
        byKey.clear()
        starts.clear()
        activeKey = undefined
        commit()
      }

      /** A finished attempt can never re-appear, so its mute is dead weight. */
      function pruneMuted(attemptId) {
        if (attemptId === undefined || attemptId === null) return
        for (const value of Array.from(muted)) {
          if (value === attemptId) muted.delete(value)
        }
      }

      function dispose() {
        disposed = true
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined }
        detach()
        listeners.clear()
      }

      return { sessionId, subscribe, getSnapshot, focus, clear, dispose }
    }

    function ensureStore(ctx, sessionId) {
      const existing = stores.get(sessionId)
      if (existing !== undefined) {
        stores.delete(sessionId)
        stores.set(sessionId, existing)
        return existing
      }
      const store = createStore(ctx, sessionId)
      stores.set(sessionId, store)
      while (stores.size > MAX_STORES) {
        const oldest = stores.keys().next().value
        if (oldest === undefined || oldest === sessionId) break
        const victim = stores.get(oldest)
        stores.delete(oldest)
        if (victim !== undefined) victim.dispose()
      }
      return store
    }

    // ─── React plumbing ──────────────────────────────────────────────────
    const useStore = typeof React.useSyncExternalStore === 'function'
      ? function useStore(store) {
          return React.useSyncExternalStore(store.subscribe, store.getSnapshot)
        }
      : function useStore(store) {
          const [value, setValue] = React.useState(store.getSnapshot)
          React.useEffect(function () {
            return store.subscribe(function () { setValue(store.getSnapshot()) })
          }, [store])
          return value
        }

    function statusLabel(record, tr) {
      if (record === undefined) return tr('status.done')
      if (record.status === 'streaming') return tr('status.streaming')
      if (record.status === 'running') return tr('status.running')
      if (record.status === 'error') return tr('status.error')
      return tr('status.done')
    }

    function StatusDot({ color }) {
      return h('span', {
        'aria-hidden': 'true',
        style: {
          flex: 'none',
          width: '7px',
          height: '7px',
          borderRadius: '50%',
          background: color,
          boxShadow: '0 0 0 3px color-mix(in srgb, ' + color + ' 18%, transparent)',
        },
      })
    }

    // The record status only knows about writes; the turn can keep running long
    // after a write settles (thinking, more tools, more narration). The dock's
    // standard props carry a session-status hook, but its shape is not part of
    // the public contract, so read it defensively and treat anything unexpected
    // as "no opinion" instead of guessing.
    const BUSY_TURN = new Set(['streaming', 'running', 'thinking', 'generating', 'waiting', 'busy', 'queued'])
    const IDLE_TURN = new Set(['idle', 'done', 'finished', 'ready', 'stopped', 'settled'])

    function turnPhase(props) {
      const hook = props !== undefined && props !== null ? props.useSessionStatus : undefined
      if (typeof hook !== 'function') return undefined
      let value
      try {
        value = hook()
      } catch (error) {
        return undefined
      }
      if (value === undefined || value === null) return undefined
      let raw
      if (typeof value === 'string') raw = value
      else if (value.status !== undefined) raw = value.status
      else if (value.state !== undefined) raw = value.state
      else if (value.phase !== undefined) raw = value.phase
      return typeof raw === 'string' ? raw.toLowerCase() : undefined
    }

    function DockBody(props) {
      const store = props.store
      const tr = translator(props.t)
      const snap = useStore(store)
      // The bar is permanent furniture above the composer: it mounts collapsed
      // and opens itself only when a fresh write begins.
      const [collapsed, setCollapsed] = React.useState(true)
      const [follow, setFollow] = React.useState(true)
      const [settings, setSettings] = React.useState(loadSettings)
      const [showSettings, setShowSettings] = React.useState(false)
      // Live height while a drag is in flight; null means "use the stored one".
      const [liveHeight, setLiveHeight] = React.useState(null)
      const codeRef = React.useRef(null)

      const records = snap.records
      const manual = React.useRef(false)
      const seenCount = React.useRef(records.length)
      let active
      if (records.length > 0) {
        active = records[records.length - 1]
        for (const record of records) {
          if (record.key === snap.activeKey) active = record
        }
      }

      const empty = records.length === 0
      const status = empty ? 'idle' : (active !== undefined ? active.status : 'done')
      const streaming = status === 'streaming' || status === 'running'
      const phase = turnPhase(props)
      const turnBusy = phase !== undefined && BUSY_TURN.has(phase)

      React.useEffect(function () {
        const element = codeRef.current
        if (element !== null && follow) element.scrollTop = element.scrollHeight
      })

      // Auto-open on the first new write, unless the reader already decided
      // the state they want.
      React.useEffect(function () {
        const count = records.length
        const grew = count > seenCount.current && count > 0
        if (grew && settings.autoExpand && !manual.current) setCollapsed(false)
        seenCount.current = count
      })

      // Optional: fold the bar back down once the turn has gone quiet, so a
      // finished conversation leaves the composer unobstructed again. The
      // timer is held in a ref on purpose: a cleanup-based one gets cancelled
      // by the next render, which is exactly why "finished" never fired.
      const quietAt = React.useRef(-1)
      const quietTimer = React.useRef(null)
      React.useEffect(function () {
        if (!settings.autoCollapse || streaming || turnBusy) {
          if (quietTimer.current !== null) {
            clearTimeout(quietTimer.current)
            quietTimer.current = null
          }
          quietAt.current = -1
          return
        }
        if (quietAt.current === snap.updatedAt) return
        quietAt.current = snap.updatedAt
        if (quietTimer.current !== null) clearTimeout(quietTimer.current)
        quietTimer.current = setTimeout(function () {
          quietTimer.current = null
          setCollapsed(true)
        }, AUTOCLOSE_QUIET_MS)
      })

      function toggleCollapsed() {
        manual.current = true
        setCollapsed(function (value) { return !value })
      }

      function updateSetting(key, value) {
        const next = Object.assign({}, settings)
        next[key] = value
        setSettings(next)
        saveSettings(next)
      }

      /**
       * Drag the top edge: the panel grows upward with a fixed height, so the
       * code below never pushes the composer around.
       */
      function startResize(event) {
        if (event === null || event === undefined) return
        if (typeof event.button === 'number' && event.button !== 0) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        const startY = event.clientY
        const startHeight = liveHeight !== null ? liveHeight : settings.height
        let current = startHeight

        function move(inner) {
          current = clampHeight(startHeight + (startY - inner.clientY))
          setLiveHeight(current)
        }

        function up() {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          const next = Object.assign({}, settings, { height: current })
          setSettings(next)
          saveSettings(next)
          setLiveHeight(null)
        }

        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const built = buildLines(active, streaming ? TAIL_STREAM : TAIL_IDLE)

      const tabs = []
      const seen = new Set()
      for (let index = records.length - 1; index >= 0 && tabs.length < 6; index -= 1) {
        const record = records[index]
        if (typeof record.path !== 'string' || record.path === '') continue
        const key = pathKey(record.path)
        if (seen.has(key)) continue
        seen.add(key)
        tabs.push(record)
      }
      tabs.reverse()

      function onScroll() {
        const element = codeRef.current
        if (element === null) return
        const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24
        if (atBottom !== follow) setFollow(atBottom)
      }

      const rows = built.rows.map(function (row, index) {
        const mark = row.mark
        return h('div', {
          key: index,
          style: {
            display: 'flex',
            alignItems: 'baseline',
            minHeight: '18px',
            background: ROW_BACKGROUND[mark] !== undefined ? ROW_BACKGROUND[mark] : 'transparent',
          },
        },
          h('span', { style: GUTTER_STYLE }, row.no === undefined ? '' : String(row.no)),
          h('span', { style: Object.assign({}, MARK_STYLE, { color: MARK_COLOR[mark] || 'transparent' }) }, mark === ' ' ? '' : mark),
          h('span', { style: LINE_STYLE }, row.text === '' ? ' ' : row.text),
        )
      })

      const tabRow = tabs.length > 1
        ? h('div', { className: 'lc-tabs', style: TABS_STYLE }, tabs.map(function (record) {
            return h('button', {
              key: record.key,
              type: 'button',
              className: 'lc-chip',
              'data-active': record === active ? 'true' : 'false',
              title: record.path,
              onClick: function () { store.focus(record.key) },
            }, baseName(record.path))
          }))
        : null

      return h('section', {
        className: 'lc-root',
        'data-testid': 'live-code-dock',
        'aria-label': tr('title'),
        style: collapsed ? ROOT_STYLE : Object.assign({}, ROOT_STYLE, { height: String(liveHeight !== null ? liveHeight : settings.height) + 'px' }),
      },
        collapsed ? null : h('div', {
          className: 'lc-resize',
          style: RESIZE_STYLE,
          title: tr('resize'),
          'aria-label': tr('resize'),
          onPointerDown: startResize,
        }),
        h('div', { style: HEAD_STYLE },
          h(StatusDot, { color: STATUS_COLOR[status] !== undefined ? STATUS_COLOR[status] : STATUS_COLOR.done }),
          h('button', {
            type: 'button',
            className: 'lc-title',
            style: TITLE_BTN_STYLE,
            'aria-expanded': collapsed ? 'false' : 'true',
            'aria-label': collapsed ? tr('expand') : tr('collapse'),
            onClick: toggleCollapsed,
          },
            h('span', {
              style: {
                flex: 'none',
                fontSize: '13px',
                lineHeight: '20px',
                fontWeight: '500',
                color: 'var(--dsw-alias-label-primary, #1f2329)',
              },
            }, tr('title')),
          h('span', { style: MUTED_STYLE }, empty ? tr('status.idle') : statusLabel(active, tr)),
          ),
          h('span', { style: PATH_STYLE, title: active !== undefined && active.path !== '' ? active.path : '' },
            empty ? '' : (active !== undefined && active.path !== '' ? baseName(active.path) : tr('noPath'))),
          h('span', { style: { flex: '1 1 auto', minWidth: '8px' } }),
          empty ? null : h('span', { style: MUTED_STYLE }, tr('count', { n: records.length })),
          h('button', {
            type: 'button',
            className: 'lc-icon lc-gear',
            title: tr('settings'),
            'aria-label': tr('settings'),
            'aria-pressed': showSettings ? 'true' : 'false',
            onClick: function () {
              // The overlay sits inside the panel box, so a folded bar has to
              // open up first or the clipped overlay would be invisible.
              if (collapsed) setCollapsed(false)
              setShowSettings(function (value) { return !value })
            },
          }, '\u2699'),
          h('button', {
            type: 'button',
            className: 'lc-icon',
            'aria-label': collapsed ? tr('expand') : tr('collapse'),
            onClick: toggleCollapsed,
          }, collapsed ? '\u25B8' : '\u25BE'),
        ),
        showSettings ? h('div', { className: 'lc-settings', style: SETTINGS_STYLE },
          h('label', { style: SETTING_ROW_STYLE },
            h('input', {
              type: 'checkbox',
              className: 'lc-switch',
              checked: settings.autoExpand,
              onChange: function () { updateSetting('autoExpand', !settings.autoExpand) },
            }),
            h('span', null, tr('autoExpand'))),
          h('label', { style: SETTING_ROW_STYLE },
            h('input', {
              type: 'checkbox',
              className: 'lc-switch',
              checked: settings.autoCollapse,
              onChange: function () { updateSetting('autoCollapse', !settings.autoCollapse) },
            }),
            h('span', null, tr('autoCollapse'))),
          h('span', { className: 'lc-setting-hint' }, tr('settingsHint')),
        ) : null,
        collapsed || empty ? null : tabRow,
        collapsed ? null : (empty
          ? h('div', { style: EMPTY_STYLE }, tr('emptyHint'))
          : h('div', {
            ref: codeRef,
            className: 'lc-code',
            onScroll: onScroll,
            style: CODE_STYLE,
            role: 'log',
            'aria-live': 'off',
          }, rows)),
        collapsed || empty ? null : h('div', { style: FOOT_STYLE },
          h('span', {
            style: { cursor: 'pointer' },
            onClick: function () { setFollow(true) },
          }, follow ? tr('follow') : tr('unfollow')),
          built.hidden > 0 ? h('span', null, tr('hidden', { n: built.hidden })) : null,
          h('span', { style: { flex: '1 1 auto', minWidth: '8px' } }),
          h('button', {
            type: 'button',
            className: 'lc-clear',
            title: tr('clear'),
            'aria-label': tr('clear'),
            onClick: function () { store.clear() },
          }, tr('clear')),
        ),
      )
    }

    /** Resolve the dock's store for the bound Session and render its body. */
    function LiveCodeDock(props) {
      const sessionId = props.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return null
      const store = ensureStore(pluginCtx, sessionId)
      return h(DockBody, { store, t: props.t })
    }

    // ─── plugin ──────────────────────────────────────────────────────────
    return {
      inject: ['slots', 'sessions', 'locale'],
      apply(ctx) {
        pluginCtx = ctx

        const locale = ctx.get('locale')
        if (locale !== undefined && typeof locale.register === 'function') {
          ctx.effect(function () { return locale.register(NS, DICT) }, 'dsh-live-edits: dictionaries')
        }
        const styles = ctx.get('styles')
        if (styles !== undefined && typeof styles.insert === 'function') {
          try { styles.insert(CSS) } catch (error) { /* styling is decorative only */ }
        }

        ctx.slots.inject(SLOT, function () {
          return ctx.slots.register({ name: SLOT, id: ENTRY, order: ORDER, locale: NS }, LiveCodeDock)
        })
      },
    }
  },
})
