import type { Objects } from './objects.ts'

type Client = {
  getBucketVersioning(bucket:string):Promise<{status:number,versionStatus?:string}>
  put(key:string,body:Buffer,options:{headers:Record<string,string>}):Promise<unknown>
  get(key:string):Promise<{content?:unknown}>
  delete(key:string):Promise<unknown>
}

// Native OSS ignores forbid-overwrite on versioned and suspended buckets.
export async function ossObjects(client: Client, bucket: string): Promise<Objects> {
  const {status,versionStatus} = await client.getBucketVersioning(bucket)
  if (status !== 200 || versionStatus !== undefined) throw new Error('OSS requires a never-versioned bucket.')
  return {
    async put(key,body) {
      await client.put(key,body,{headers:{'x-oss-forbid-overwrite':'true','Content-Type':'application/octet-stream'}})
    },
    async get(key) {
      const {content} = await client.get(key)
      if (!Buffer.isBuffer(content)) throw new Error('Invalid OSS object.')
      return content
    },
    async remove(key) { await client.delete(key) },
    close() {},
  }
}

export async function aliyun(region:string,bucket:string,accessKeyId:string,accessKeySecret:string,stsToken?:string) {
  if (!/^oss-[a-z0-9-]+$/.test(region)) throw new Error('Expected a region such as oss-cn-hangzhou.')
  const {default:OSS} = await import('ali-oss')
  const client = new OSS({region,bucket,accessKeyId,accessKeySecret,stsToken,secure:true,authorizationV4:true,timeout:10_000})
  // The SDK implements getBucketVersioning, which the external type declarations omit.
  try { return await ossObjects(client as typeof client & Client,bucket) }
  catch { throw new Error('Cannot verify OSS versioning. Check bucket status, region and permissions.') }
}
