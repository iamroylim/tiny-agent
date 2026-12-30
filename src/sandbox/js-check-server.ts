import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { newQuickJSWASMModule, type QuickJSContext } from 'quickjs-emscripten'
import { checkInput, checkTool, outputLimit } from './js-check-client.ts'

async function evaluate(source: string, expression: string): Promise<string> {
  const wasm = await newQuickJSWASMModule()
  using runtime = wasm.newRuntime({ memoryLimitBytes: 8 * 1024 * 1024, maxStackSizeBytes: 256 * 1024 })
  using context = runtime.newContext()
  const deadline = performance.now() + 200
  runtime.setInterruptHandler(() => performance.now() >= deadline)

  function checked(result: ReturnType<QuickJSContext['evalCode']>, failure: string) {
    if (performance.now() >= deadline) throw new Error('JS evaluation timed out.')
    if (result.error) throw new Error(failure)
    return result.value
  }

  // getString reads a NUL-terminated C string. Preserve JS string contents
  // with a captured serializer that will only receive a bounded primitive.
  using json = context.getProp(context.global, 'JSON')
  using stringify = context.getProp(json, 'stringify')
  // Guest logging must never write into the MCP stdio transport or call the host.
  {
    using sink = context.evalCode('globalThis.console = {log(){},info(){},warn(){},error(){},debug(){}}')
    checked(sink, 'JS initialization failed.')
  }
  {
    using loaded = context.evalCode(source, 'source.js', { type: 'global' })
    checked(loaded, 'JS source failed.')
  }

  using evaluated = context.evalCode(`(\n${expression}\n)`, 'check.js', { type: 'global' })
  const value = checked(evaluated, 'JS expression failed.')
  if (context.eq(value, context.null)) return 'null'
  switch (context.typeof(value)) {
    case 'undefined': return 'undefined'
    case 'number': return String(context.getNumber(value))
    case 'boolean': return String(context.eq(value, context.true))
    case 'string': {
      using length = context.getProp(value, 'length')
      if (context.getNumber(length) > outputLimit) throw new Error('JS output exceeds 4 KiB.')
      using encoded = context.callFunction(stringify, context.undefined, value)
      const text: string = JSON.parse(context.getString(checked(encoded, 'JS output failed.')))
      if (Buffer.byteLength(text) > outputLimit) throw new Error('JS output exceeds 4 KiB.')
      return text
    }
    default: throw new Error('JS check result must be a string, number, boolean, null or undefined.')
  }
}

const server = new McpServer({ name: 'tiny-agent-check', version: '0.2.0' })
server.registerTool(checkTool, {
  description: 'Evaluate a synchronous JS expression in a fresh QuickJS context.',
  inputSchema: checkInput,
}, async ({ source, expression }) => ({
  content: [{ type: 'text', text: await evaluate(source, expression) }],
}))

await server.connect(new StdioServerTransport(process.stdin, process.stdout, {
  maxBufferSize: 128 * 1024,
}))
