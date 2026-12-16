// app.mjs — 程序化入口（契约 4.1）：进程内构建 HTTP 应用，不监听端口、不预热真实 CLI。
//
// service.mjs 是薄壳：解析参数 → 读配置 → 构造真实引擎 → createApp() → listen() → 信号处理。
// 运行时行为与抽取前完全一致（启动日志、SIGTERM/SIGINT、launchd、CLI 参数
// --config/--port/--data-dir 全部保留在 service.mjs）。
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ClaudeEngine } from './engine.mjs'
import { HttpRouter, sendJson } from './http.mjs'
import { ApiKeyStore } from './keys-store.mjs'
import { registerSystemRoutes } from './routes/system.mjs'
import { registerWorkspaceRoutes } from './routes/workspaces.mjs'
import { registerSessionRoutes } from './routes/sessions.mjs'
import { registerStreamingRoutes } from './routes/streaming.mjs'
import { registerModelRoutes } from './routes/models.mjs'
import { registerFsRoutes } from './routes/fs.mjs'
import { registerFileRoutes } from './routes/files.mjs'
import { registerSkillRoutes } from './routes/skills.mjs'
import { registerPluginRoutes } from './routes/plugins.mjs'
import { registerQuestionRoutes } from './routes/questions.mjs'
import { registerApiKeyRoutes } from './routes/keys.mjs'
import { collectEvents } from './replay.mjs'

const execFileAsync = promisify(execFile)

/** 版本号以 package.json 为单一事实来源 */
export const SERVICE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version
  } catch { return 'unknown' }
})()

/** 缺省配置（service.mjs 的 loadConfig 以此为底合并文件配置；测试 harness 也用它构造 cfg） */
export const DEFAULT_CONFIG = {
  pathPrefix: '/api/v1',
  port: 3082,
  bind: '127.0.0.1',
  allowRemote: false,
  cors: true,
  claudeBin: 'claude',
  defaultMode: 'default',
  defaultModel: '',
  defaultWorkspace: '',
  apiKeys: [],
  customSkillDirs: [],
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  adminRemoteAccess: false,
  /** 一轮对话「无事件停滞」上限；持续有事件不会被打断 */
  turnStallTimeoutMs: 180_000,
  /** 空闲会话进程回收（0=不回收；回收后下次 prompt 自动 --resume 复活） */
  sessionIdleTimeoutMs: 30 * 60_000,
  /** 并发会话进程上限 */
  maxSessions: 32,
  /** 启动看门狗：spawn 后首条消息 N ms 内零输出（launchd/TCC 挂起）则杀掉重建重发一次 */
  startupStallMs: 30_000,
  /** token 级流式（--include-partial-messages） */
  streamPartial: true,
}

/**
 * 进程内构建 HTTP 应用：构造路由 → createServer。不 listen。
 *
 * @param {object} [opts]
 * @param {object} [opts.cfg]        合并后的配置对象（DEFAULT_CONFIG ⊕ 文件配置），需含 dataDir
 * @param {string} [opts.dataDir]    数据目录
 * @param {object} [opts.engine]     引擎实例（测试注入 FakeEngine；缺省由 cfg 构造真实引擎）
 * @param {object} [opts.keyStore]   可选；缺省 new ApiKeyStore(dataDir, cfg.apiKeys)
 * @param {function} [opts.log]      可选 (level, msg, extra?) => {}
 * @param {object} [opts.deps]       可选测试接缝：{ onenatRelay, onenatFactory }
 * @returns {Promise<{server, router, engine, keyStore, ctx, cfg, prefix,
 *   listen({port?, bind?, host?}): Promise<{port:number}>, close(): Promise<void>}>}
 */
export async function createApp({ cfg, dataDir, engine, keyStore, log, deps = {} } = {}) {
  dataDir = dataDir || cfg?.dataDir || process.cwd()
  cfg = { ...DEFAULT_CONFIG, ...(cfg || {}) }
  cfg.dataDir = dataDir // 供缺省工作目录兜底（routes 内不可达模块级 dataDir 时经 cfg 取）
  log = log || ((level, msg, extra) => {
    console.error(`${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`)
  })
  const prefix = cfg.pathPrefix || '/api/v1'

  engine = engine || new ClaudeEngine({
    claudeBin: cfg.claudeBin,
    cwd: dataDir,
    dataDir,
    defaultMode: cfg.defaultMode,
    defaultModel: cfg.defaultModel,
    streamPartial: cfg.streamPartial,
    sessionIdleTimeoutMs: cfg.sessionIdleTimeoutMs,
    maxSessions: cfg.maxSessions,
    turnStallTimeoutMs: cfg.turnStallTimeoutMs,
    startupStallMs: cfg.startupStallMs,
    log: (level, msg, extra) => log(level, msg, extra),
  })

  keyStore = keyStore || new ApiKeyStore(dataDir, cfg.apiKeys)
  keyStore.ensureReady()
  keyStore.ensureAdminToken()

  const startedAt = Date.now()
  const sseClients = new Set()
  const ctx = { dataDir, startedAt, version: SERVICE_VERSION, prefix, engine, sseClients, cliVersion: null, collectEvents }

  // CLI 版本探测（与抽取前一致：失败静默，non-fatal）
  ;(async () => {
    try {
      const r = await execFileAsync(cfg.claudeBin, ['--version'], { timeout: 15000 })
      ctx.cliVersion = r.stdout.trim().match(/\d+\.\d+\.\d+[^\s)]*/)?.[0] || r.stdout.trim().split(/\s+/)[0]
    } catch { /* non-fatal */ }
  })()

  engine.on('session-event', ev => {
    for (const c of sseClients) {
      if (c.sessionId === ev.sessionId || c.sessionId === '*') c.send('session.event', ev)
    }
  })
  engine.on('interaction', entry => {
    log('info', `pending interaction ${entry.kind} session=${entry.sessionId} tool=${entry.toolName} id=${entry.msgId}`)
  })

  // ---------- router ----------

  const router = new HttpRouter(cfg)
  router.setAuthService(keyStore)
  router.setRemoteGate(req => {
    if (cfg.allowRemote) return false
    const addr = req.socket?.remoteAddress || ''
    const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.')
    return !loopback
  })

  registerSystemRoutes(router, cfg, ctx, keyStore)
  registerWorkspaceRoutes(router, engine, cfg, ctx)
  registerSessionRoutes(router, engine, cfg, ctx)
  registerStreamingRoutes(router, engine, cfg, ctx)
  registerModelRoutes(router, engine, cfg, ctx)
  registerFsRoutes(router, cfg)
  registerFileRoutes(router, engine, cfg)
  registerSkillRoutes(router, cfg)
  registerPluginRoutes(router, cfg)
  registerQuestionRoutes(router, engine)
  registerApiKeyRoutes(router, { ...cfg, serviceVersion: SERVICE_VERSION }, keyStore)

  // oneNat 公网中继（0.10.x 家族能力）：测试可经 deps.onenatRelay 注入替身；
  // 生产实现由共享模块 server/onenat-relay/ 接线（Wave 2），此处先保留接缝。
  ctx.onenatRelay = deps.onenatRelay || null
  ctx.onenatFactory = deps.onenatFactory || null

  const server = createServer(async (req, res) => {
    try {
      const handled = await router.dispatch(req, res, prefix)
      if (!handled && !res.headersSent) {
        sendJson(res, 404, { ok: false, error: `Endpoint not found: ${req.url}`, code: 'NOT_FOUND' })
      }
    } catch (e) {
      log('error', `dispatch error: ${e.stack || e.message}`, { url: req.url })
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message, code: 'INTERNAL_ERROR' })
      else res.end()
    }
  })

  let listeningPort = 0

  /** 监听端口（port 0 = 随机）。不做引擎预热——那是调用方（service.mjs）的职责。 */
  async function listen({ port, bind, host } = {}) {
    const p = port ?? cfg.port ?? 0
    const b = bind || host || cfg.bind || '127.0.0.1'
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(p, b, resolve)
    })
    listeningPort = server.address()?.port ?? 0
    if (p === 0 && listeningPort) cfg.port = listeningPort // 随机端口时让状态接口读到真实端口
    return { port: listeningPort }
  }

  async function close() {
    try { engine.stop?.() } catch { /* 尽力而为 */ }
    await new Promise((resolve) => server.close(() => resolve()))
    try { await deps.onenatRelay?.close?.() } catch { /* 尽力而为 */ }
  }

  return { server, router, engine, keyStore, ctx, cfg, prefix, listen, close }
}
