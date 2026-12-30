import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  DEFAULT_INHERITED_ENV_VARS, StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

export const checkTool = 'check_js'
export const outputLimit = 4 * 1024

const boundedText = (bytes: number) => z.string().max(bytes)
  .refine(text => Buffer.byteLength(text) <= bytes, `Expected at most ${bytes} UTF-8 bytes.`)

export const checkInput = z.strictObject({
  source: boundedText(16 * 1024),
  expression: boundedText(1024).refine(text => text.trim().length > 0, 'Expected an expression.'),
})

const serverPath = fileURLToPath(new URL('./js-check-server.ts', import.meta.url))
// The SDK merges its inherited variables into the supplied environment.
const serverEnv = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map(name => [name, '']))

export async function checkJS(source: string, expression: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  if (!checkInput.safeParse({ source, expression }).success) {
    throw new Error('Expected up to 16 KiB of source and a nonempty expression of up to 1 KiB.')
  }

  const client = new Client({ name: 'tiny-agent', version: '0.2.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    env: serverEnv,
    stderr: 'ignore',
    maxBufferSize: 32 * 1024,
  })
  const timeout = AbortSignal.timeout(3_000)
  const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  let result: CallToolResult
  try {
    await client.connect(transport, options)
    const { tools } = await client.listTools(undefined, options)
    if (!tools.some(tool => tool.name === checkTool)) throw new Error('Missing JS check tool.')
    result = await client.callTool(
      { name: checkTool, arguments: { source, expression } }, CallToolResultSchema, options,
    ) as CallToolResult
  } catch {
    signal?.throwIfAborted()
    throw new Error(options.signal.aborted ? 'JS check server timed out.' : 'JS check server failed.')
  } finally {
    await client.close()
  }

  const [content] = result.content
  if (result.isError) {
    throw new Error(content?.type === 'text' ? content.text.slice(0, 160) : 'JS check failed.')
  }
  if (result.content.length !== 1 || content?.type !== 'text' ||
      Buffer.byteLength(content.text) > outputLimit) {
    throw new Error('Invalid JS check result.')
  }
  return content.text
}
