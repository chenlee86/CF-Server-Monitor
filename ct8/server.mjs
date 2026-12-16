import http from 'node:http'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'
import worker, { MetricsBroadcaster } from '../src/index.js'

process.umask(0o077)
const port = Number(process.env.MONITOR_PORT || 55351)
const hostname = process.env.MONITOR_HOST
if (!hostname) throw Error('Set MONITOR_HOST to the public hostname')
const live = process.argv[2] === 'live'
const file = live ? 'live.sqlite' : 'stage.sqlite'
if (!existsSync(file)) throw Error('Missing snapshot')
const sql = new DatabaseSync(file)
sql.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000')
const DB = {
  prepare(query) {
    const stmt = sql.prepare(query)
    let params = []
    return {
      bind(...args) { params = args.map(x => typeof x === 'boolean' ? Number(x) : x); return this },
      first(col) { const row = stmt.get(...params); return (col ? row?.[col] : row) ?? null },
      all() { return { success:true, results:stmt.all(...params) } },
      run() { const {changes,lastInsertRowid} = stmt.run(...params)
        return { success:true, results:[], meta:{ changes, last_row_id:lastInsertRowid } } }
    }
  },
  batch(stmts) {
    sql.exec('BEGIN')
    try {
      const result = stmts.map(s => s.all())
      sql.exec('COMMIT')
      return result
    } catch(e) { sql.exec('ROLLBACK'); throw e }
  }
}
const runtime = k => sql.prepare('SELECT value FROM local_runtime WHERE name=?').get(k)?.value
const assets = resolve('dist') + sep
const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp','.woff2':'font/woff2','.json':'application/json','.ico':'image/x-icon'}
function asset(req) {
  const path = resolve(assets, '.' + new URL(req.url).pathname)
  if (!path.startsWith(assets) || !statSync(path,{throwIfNoEntry:false})?.isFile()) return new Response(null,{status:404})
  return new Response(readFileSync(path), {headers:{'content-type':types[extname(path)] || 'application/octet-stream'}})
}

// Delay the Node handshake until the original Worker has authorized the upgrade.
globalThis.WebSocketPair = class {
  constructor() {
    const queue = [], listeners = []
    let socket
    this.client = ws => {
      socket = ws
      for (const args of listeners) ws.addEventListener(...args)
      ws.on('error',()=>{})
      for (const msg of queue) ws.send(msg)
    }
    this.server = {
      accept() {},
      addEventListener(...args) { listeners.push(args) },
      send(msg) { if(socket) socket.send(msg); else queue.push(msg) },
      close(code,reason) { socket?.close(code,reason) },
      serializeAttachment(data) { this.data = data },
      deserializeAttachment() { return this.data }
    }
  }
}
globalThis.WebSocketRequestResponsePair = class {
  constructor(request,response) { Object.assign(this,{request,response}) }
}
const NativeResponse = Response
globalThis.Response = class extends NativeResponse {
  constructor(body,init) {
    if (init?.status === 101) return init
    super(body,init)
  }
}
const clients = new Set()
let alarm
const report = e => console.error(new Date().toISOString(),e.name,e.code || '',e.stack?.split('\n')[1]?.trim())
const state = {
  getWebSockets:()=>[...clients],
  setWebSocketAutoResponse(pair) { this.pair = pair },
  acceptWebSocket(ws) {
    clients.add(ws)
    ws.addEventListener('close',()=>clients.delete(ws))
    ws.addEventListener('message',({data})=>{
      if(data===this.pair.request) ws.send(this.pair.response)
      else broadcaster.webSocketMessage(ws,data).catch(report)
    })
  },
  storage:{
    async get(k) { return JSON.parse(runtime('state:'+k) || 'null') },
    async put(k,v) { sql.prepare('INSERT OR REPLACE INTO local_runtime VALUES (?,?)').run('state:'+k,JSON.stringify(v)) },
    async setAlarm(time) {
      clearTimeout(alarm)
      alarm = setTimeout(()=>broadcaster.alarm().catch(report),Math.max(0,time-Date.now()))
    }
  }
}
const env = { DB, API_SECRET:runtime('report'), ASSETS:{fetch:asset},
  METRICS_BROADCASTER:{idFromName:n=>n,get:()=>({fetch:(r,init)=>broadcaster.fetch(typeof r==='string'?new Request(r,init):r)})} }
const broadcaster = new MetricsBroadcaster(state,env)
const ctx = {waitUntil:p=>Promise.resolve(p).catch(report)}
const wss = new WebSocketServer({noServer:true,maxPayload:2**20})
async function run(req,upgrade) {
  const host = req.headers.host
  if (![hostname,'127.0.0.1:'+port].includes(host)) return new Response(null,{status:403})
  const url = new URL('https://'+host+req.url)
  if (!live && req.method!=='GET') return new Response(null,{status:503})
  if (url.pathname==='/healthz') return new Response('ok')
  const headers = new Headers(req.headers)
  if (!upgrade) headers.delete('upgrade')
  const opts = {method:req.method,headers}
  if (!['GET','HEAD'].includes(req.method)) {
    let size=0
    const chunks=[]
    for await(const chunk of req) {
      if((size+=chunk.length)>8388608) return new Response(null,{status:413})
      chunks.push(chunk)
    }
    opts.body = Buffer.concat(chunks)
  }
  const request = new Request(url,opts)
  if (req.method==='GET' && !upgrade && url.pathname!=='/dashboard.html' && !url.pathname.startsWith('/_')) {
    const res=asset(request)
    if(res.ok) return res
  }
  return worker.fetch(request,env,ctx)
}
const server = http.createServer(async(req,res)=>{
  try {
    const result = await run(req,false)
    for(const [k,v] of result.headers) if(k!=='set-cookie') res.setHeader(k,v)
    if(result.headers.has('set-cookie')) res.setHeader('set-cookie',result.headers.getSetCookie())
    res.writeHead(result.status)
    res.end(Buffer.from(await result.arrayBuffer()))
  } catch(e) { report(e); if(!res.headersSent) res.writeHead(500); res.end() }
})
server.on('upgrade',async(req,socket,head)=>{
  socket.on('error',()=>{})
  try {
    const result = await run(req,true)
    if(result.status===101) wss.handleUpgrade(req,socket,head,result.webSocket)
    else socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  } catch(e) { report(e); socket.destroy() }
})
server.listen(port,'127.0.0.1')
function schedule() {
  setTimeout(()=>{
    schedule()
    if (!existsSync('cron.enabled')) return
    const now = new Date()
    worker.scheduled({cron:'*/1 * * * *'},env,ctx).then(()=>console.log('minute',now.toISOString())).catch(report)
    if(now.getUTCMinutes()===0) worker.scheduled({cron:'0 * * * *'},env,ctx).catch(report)
  },60010-Date.now()%60000)
}
if(live) schedule()
