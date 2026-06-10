/**
 * Steam Guard Watcher — runs on Render (free tier)
 * Watches Gmail via IMAP IDLE, extracts Steam Guard codes, writes to Firestore.
 * Steam accounts are loaded dynamically from Firestore — no env var config needed.
 */

const { ImapFlow } = require('imapflow')
const { simpleParser } = require('mailparser')
const admin = require('firebase-admin')
const http = require('http')

// ─── CONFIG (set these as environment variables in Render) ────────────────────
const GMAIL_USER     = process.env.GMAIL_USER       // your Gmail address
const GMAIL_PASSWORD = process.env.GMAIL_PASSWORD   // Google App Password (16 chars)

const FIREBASE_PROJECT_ID   = process.env.FIREBASE_PROJECT_ID   || 'l3eblgame'
const FIREBASE_CLIENT_EMAIL = process.env.FIREBASE_CLIENT_EMAIL
const FIREBASE_PRIVATE_KEY  = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
// ─────────────────────────────────────────────────────────────────────────────

// Init Firebase Admin
admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   FIREBASE_PROJECT_ID,
    clientEmail: FIREBASE_CLIENT_EMAIL,
    privateKey:  FIREBASE_PRIVATE_KEY,
  }),
})
const db = admin.firestore()

// In-memory list of known Steam usernames that use email 2FA (no shared_secret)
// Accounts with shared_secret use TOTP — watcher skips them
let knownUsernames = new Set()

async function refreshSteamAccounts() {
  try {
    const snap = await db.collection('steamAccounts').get()
    const emailAccounts = snap.docs
      .filter(d => !d.data().shared_secret) // skip TOTP accounts
      .map(d => d.data().steamUsername)
      .filter(Boolean)
    knownUsernames = new Set(emailAccounts)
    const totpCount = snap.docs.filter(d => d.data().shared_secret).length
    console.log(`🔄 Accounts loaded — email: [${[...knownUsernames].join(', ')}] | totp (skipped): ${totpCount}`)
  } catch (err) {
    console.error('Failed to load Steam accounts from Firestore:', err.message)
  }
}

// ─── Health check HTTP server (keeps Render web service alive) ───────────────
const PORT = process.env.PORT || 3000
let lastEmailAt = null
let codesWritten = 0

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    status: 'running',
    accounts: [...knownUsernames],
    lastEmailAt,
    codesWritten,
    uptime: Math.floor(process.uptime()) + 's',
  }))
}).listen(PORT, () => {
  console.log(`🌐 Health server on port ${PORT}`)
})
// ─────────────────────────────────────────────────────────────────────────────

function extractCode(text) {
  if (!text) return null
  const lineMatch = text.match(/^\s*([A-Z0-9]{5})\s*$/m)
  if (lineMatch) return lineMatch[1]
  const labelMatch = text.match(/code[:\s]+([A-Z0-9]{5})\b/i)
  if (labelMatch) return labelMatch[1]
  const genericMatch = text.match(/\b([A-Z0-9]{5})\b/)
  if (genericMatch) return genericMatch[1]
  return null
}

function extractUsername(text) {
  if (!text) return null

  // 1. Try to find a known Steam username mentioned in the email body
  for (const username of knownUsernames) {
    // Case-insensitive match of the username anywhere in the body
    const regex = new RegExp(`\\b${username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    if (regex.test(text)) return username
  }

  // 2. Try generic patterns (Steam emails often say "Hello, <username>")
  const patterns = [
    /Steam account[:\s]+(\S+)/i,
    /account name[:\s]+(\S+)/i,
    /Hello,?\s+(\S+)/i,
  ]
  for (const p of patterns) {
    const m = text.match(p)
    if (m && m[1].length > 2) {
      const candidate = m[1].replace(/[,.]$/, '')
      // Only return if it matches a known account
      if (knownUsernames.has(candidate)) return candidate
    }
  }

  // 3. If only one account is configured, use it
  if (knownUsernames.size === 1) return [...knownUsernames][0]

  return null
}

async function processEmail(client, uid) {
  try {
    const msg = await client.fetchOne(uid, { source: true })
    if (!msg) return
    const parsed = await simpleParser(msg.source)
    const from = parsed.from?.text ?? ''
    if (!from.toLowerCase().includes('steampowered.com')) return

    const body = parsed.text ?? ''
    const code = extractCode(body)
    if (!code) {
      console.log('⚠  Steam email found but no code extracted')
      console.log('   Body snippet:', body.slice(0, 300))
      return
    }

    const username = extractUsername(body)
    if (!username) {
      console.log(`⚠  Code found (${code}) but could not determine Steam username`)
      console.log(`   Known accounts: [${[...knownUsernames].join(', ')}]`)
      return
    }

    console.log(`✅ Steam Guard [${username}]: ${code}`)
    await db.collection('steamGuardCodes').doc(username).set({
      code,
      used: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    })
    lastEmailAt = new Date().toISOString()
    codesWritten++
    console.log(`   → Firestore: steamGuardCodes/${username}`)
  } catch (err) {
    console.error('Error processing email:', err.message)
  }
}

function createClient() {
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_PASSWORD },
    logger: false,
  })
}

async function startWatcher() {
  if (!GMAIL_USER || !GMAIL_PASSWORD) {
    console.error('❌ Set GMAIL_USER and GMAIL_PASSWORD environment variables')
    process.exit(1)
  }

  // Load accounts from Firestore, then refresh every 5 minutes
  await refreshSteamAccounts()
  setInterval(refreshSteamAccounts, 5 * 60 * 1000)

  async function connect() {
    const client = createClient()
    try {
      await client.connect()
      console.log(`📧 IMAP connected as ${GMAIL_USER}`)

      const lock = await client.getMailboxLock('INBOX')
      try {
        // Process any existing unread Steam emails
        const existing = await client.search({ from: 'noreply@steampowered.com', seen: false })
        if (existing.length) {
          console.log(`🔍 ${existing.length} unread Steam Guard email(s) — processing...`)
          for (const uid of existing) await processEmail(client, uid)
        }

        console.log('👁  Watching inbox via IMAP IDLE...')
        client.on('exists', async () => {
          const uids = await client.search({ from: 'noreply@steampowered.com', seen: false })
          for (const uid of uids) await processEmail(client, uid)
        })

        await client.idle()
      } finally {
        lock.release()
      }
    } catch (err) {
      console.error('IMAP error:', err.message)
      console.log('🔄 Reconnecting in 15s...')
      setTimeout(connect, 15_000)
    }
  }

  await connect()
}

startWatcher()
