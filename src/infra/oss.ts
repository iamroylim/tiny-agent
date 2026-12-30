import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { withAbort, type ObjectStore } from './object-store.ts'

type OssClient = {
  getBucketVersioning(bucket: string): Promise<{ status: number, versionStatus?: string }>
  put(objectPath: string, body: Buffer, options: { headers: Record<string, string>, signal?: AbortSignal }): Promise<unknown>
  get(objectPath: string, options?: { signal?: AbortSignal }): Promise<{ content?: unknown }>
  delete(objectPath: string, options?: { signal?: AbortSignal }): Promise<unknown>
}

type OssHooks = {
  runWithSignal?: <T>(signal: AbortSignal | undefined, fn: () => Promise<T>) => Promise<T>
  onClose?: () => void
}

type UrllibParams = {
  method?: string
  content?: Buffer | string
  headers?: Record<string, string>
  timeout?: number
}

export function createAbortableOssTransport() {
  const signalStore = new AsyncLocalStorage<AbortSignal | undefined>()
  const shutdown = new AbortController()
  const httpAgent = new HttpAgent({ keepAlive: true })
  const httpsAgent = new HttpsAgent({ keepAlive: true })

  const urllib = {
    request(rawUrl: string, params: UrllibParams = {}) {
      const target = new URL(rawUrl)
      const isHttps = target.protocol === 'https:'
      const opSignal = signalStore.getStore()
      const timeoutSignal = params.timeout ? AbortSignal.timeout(params.timeout) : undefined
      const signals = [shutdown.signal, opSignal, timeoutSignal].filter((s): s is AbortSignal => Boolean(s))
      const combined = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
      if (combined?.aborted) return Promise.reject(combined.reason)

      const started = Date.now()
      return new Promise((resolve, reject) => {
        const reqFn = isHttps ? httpsRequest : httpRequest
        const req = reqFn(target, {
          method: params.method ?? 'GET',
          headers: params.headers,
          agent: isHttps ? httpsAgent : httpAgent,
          signal: combined,
        }, res => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.once('error', err => reject(combined?.aborted ? combined.reason : err))
          res.once('end', () => {
            const data = Buffer.concat(chunks)
            const status = res.statusCode ?? 500
            const headers = res.headers
            resolve({
              status,
              statusCode: status,
              headers,
              data,
              res: { status, statusCode: status, headers, size: data.length, rt: Date.now() - started },
            })
          })
        })
        req.once('error', err => reject(combined?.aborted ? combined.reason : err))
        if (params.content !== undefined) req.end(params.content)
        else req.end()
      })
    },
  }

  return {
    urllib,
    httpAgent,
    httpsAgent,
    runWithSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
      return signalStore.run(signal, fn)
    },
    close() {
      shutdown.abort(new DOMException('OSS client closed.', 'AbortError'))
      httpAgent.destroy()
      httpsAgent.destroy()
    },
  }
}

// Native OSS ignores forbid-overwrite on versioned and suspended buckets.
export async function wrapOssClient(client: OssClient, bucket: string, hooks?: OssHooks): Promise<ObjectStore> {
  const { status, versionStatus } = await client.getBucketVersioning(bucket)
  if (status !== 200 || versionStatus !== undefined) throw new Error('OSS requires a never-versioned bucket.')
  const run = <T>(signal: AbortSignal | undefined, fn: () => Promise<T>) => {
    const exec = hooks?.runWithSignal ? () => hooks.runWithSignal!(signal, fn) : fn
    return withAbort(exec(), signal)
  }
  return {
    async put(objectPath, body, signal) {
      await run(signal, () => client.put(objectPath, body, {
        headers: { 'x-oss-forbid-overwrite': 'true', 'Content-Type': 'application/octet-stream' },
        ...(signal ? { signal } : {}),
      }))
    },
    async get(objectPath, signal) {
      const { content } = await run(signal, () => client.get(objectPath, signal ? { signal } : undefined))
      if (!Buffer.isBuffer(content)) throw new Error('Invalid OSS object.')
      return content
    },
    async remove(objectPath, signal) {
      await run(signal, () => client.delete(objectPath, signal ? { signal } : undefined))
    },
    close() {
      hooks?.onClose?.()
    },
  }
}

export async function createOssObjectStore(
  region: string,
  bucket: string,
  accessKeyId: string,
  accessKeySecret: string,
  stsToken?: string,
) {
  if (!/^oss-[a-z0-9-]+$/.test(region)) throw new Error('Expected a region such as oss-cn-hangzhou.')
  const { default: OSS } = await import('ali-oss')
  const transport = createAbortableOssTransport()
  const options = {
    region, bucket, accessKeyId, accessKeySecret, stsToken,
    secure: true, authorizationV4: true, timeout: 10_000,
    urllib: transport.urllib,
    agent: transport.httpAgent,
    httpsAgent: transport.httpsAgent,
  }
  const client = new OSS(options as unknown as ConstructorParameters<typeof OSS>[0])
  // The SDK implements getBucketVersioning, which the external type declarations omit.
  try {
    return await wrapOssClient(client as typeof client & OssClient, bucket, {
      runWithSignal: transport.runWithSignal,
      onClose: transport.close,
    })
  } catch {
    transport.close()
    throw new Error('Cannot verify OSS versioning. Check bucket status, region and permissions.')
  }
}
