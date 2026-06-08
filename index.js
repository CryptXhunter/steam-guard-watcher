/**
 * Steam Guard Watcher — runs on Render (free tier)
 * Watches Gmail via IMAP IDLE, extracts Steam Guard codes, writes to Firestore.
 * Includes a tiny HTTP server so Render keeps the process alive.
 */

const { ImapFlow } = require('imapflow')
const { simpleParser } = require('mailparser')
const admin = require('firebase-admin')
const http = require('http')

// ─── CONFIG (set these as environment variables in Render) ────────────────────
const GMAIL_USER     = process.env.GMAIL_USER       // your Gmail address
const GMAIL_PASSWORD = process.env.GMAIL_PASSWORD   // Google App Password (16 chars)

const FIREBASE_PROJECT_ID   = process.env.FIREBASE_PROJECT_ID   || 'l3eblgame'
const FIREBASE_CLIENT_EMAIL = process.env.FIREBASE_CLIENT_EMAIL || 'firebase-adminsdk-fbsvc@l3eblgame.iam.gserviceaccount.com'
const FIREBASE_PRIVATE_KEY  = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')

// Map: Steam username → Gmail address that receives its Guard codes
// Format: "steamUsername=email@gmail.com,steamUsername2=email2@gmail.com"
// Or just set STEAM_USERNAMES as comma-separated usernames if all share one Gmail
const STEAM_ACCOUNTS = parseAccountsEnv(process.env.STEAM_ACCOUNTS || '')

function parseAccountsEnv(raw) {
  // Expected format: "username1=email1@gmail.com,username2=email2@gmail.com"
  // Simple format:   "username1,username2"  (all map to GMAIL_USER)
  const map = {}
  if (!raw) return map
  raw.split(',').forEach(entry => {
    const [username, email] = entry.split('=')
    if (username) map[username.trim()] = (email || GMAIL_USER || '').trim()
  })
  return map
}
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

// ─── Health check HTTP server (keeps Render web service alive) ───────────────
const PORT = process.env.PORT || 3000
let lastEmailAt = null
let codesWritten = 0

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    status: 'running',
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
  // Standalone 5-char code on its own line (most reliable for Steam Guard)
  const lineMatch = text.match(/^\s*([A-Z0-9]{5})\s*$/m)
  if (lineMatch) return lineMatch[1]
  // "code is XXXXX" or "code: XXXXX"
  const labelMatch = text.match(/code[:\s]+([A-Z0-9]{5})\b/i)
  if (labelMatch) return labelMatch[1]
  // Any 5-char uppercase alphanumeric
  const genericMatch = text.match(/\b([A-Z0-9]{5})\b/)
  if (genericMatch) return genericMatch[1]
  return null
}

function extractUsername(text, toAddress) {
  if (!text) return null
  const patterns = [
    /Steam account[:\s]+(\S+)/i,
    /account name[:\s]+(\S+)/i,
    /Hello,?\s+(\S+)/i,
  ]
  for (const p of patterns) {
    const m = text.match(p)
    if (m && m[1].length > 2) return m[1].replace(/[,.]$/, '')
  }
  // Fall back to STEAM_ACCOUNTS config
  for (const [username, email] of Object.entries(STEAM_ACCOUNTS)) {
    if (toAddress?.toLowerCase().includes(email.toLowerCase())) return username
  }
  // If only one account configured, use it
  const keys = Object.keys(STEAM_ACCOUNTS)
  if (keys.length === 1) return keys[0]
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
    const toAddress = parsed.to?.text ?? ''
    const code = extractCode(body)
    if (!code) {
      console.log('⚠  Steam email found but no code extracted')
      console.log('   Body snippet:', body.slice(0, 300))
      return
    }

    const username = extractUsername(body, toAddress)
    if (!username) {
      console.log(`⚠  Code found (${code}) but could not determine Steam username`)
      console.log('   Set STEAM_ACCOUNTS env var: "username=email@gmail.com"')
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
