import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type ObjectStore = {
  put(objectPath: string, data: Buffer, signal?: AbortSignal): Promise<void>
  get(objectPath: string, signal?: AbortSignal): Promise<Uint8Array>
  remove(objectPath: string, signal?: AbortSignal): Promise<void>
  close(): void
}

export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export function createLocalObjectStore(dir: string): ObjectStore {
  return {
    async put(objectPath, data, signal) {
      signal?.throwIfAborted()
      const path = join(dir, objectPath)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, data, { flag: 'wx', mode: 0o600, signal })
    },
    get: (objectPath, signal) => readFile(join(dir, objectPath), { signal }),
    remove: (objectPath, signal) => withAbort(rm(join(dir, objectPath), { force: true }), signal),
    close() {},
  }
}

export async function createS3ObjectStore(
  endpoint: string,
  bucketName: string,
  accessKeyId: string,
  secretAccessKey: string,
): Promise<ObjectStore> {
  const sdk = await import('@aws-sdk/client-s3')
  const s3 = new sdk.S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 2000, requestTimeout: 10000, throwOnRequestTimeout: true },
  })
  const Bucket = bucketName
  return {
    async put(Key, Body, signal) {
      await s3.send(new sdk.PutObjectCommand({ Bucket, Key, Body, IfNoneMatch: '*' }), signal ? { abortSignal: signal } : undefined)
    },
    async get(Key, signal) {
      const response = await s3.send(new sdk.GetObjectCommand({ Bucket, Key }), signal ? { abortSignal: signal } : undefined)
      return withAbort(response.Body!.transformToByteArray(), signal)
    },
    async remove(Key, signal) {
      await s3.send(new sdk.DeleteObjectCommand({ Bucket, Key }), signal ? { abortSignal: signal } : undefined)
    },
    close() { s3.destroy() },
  }
}
