import { startLocalVaultMcp } from './vault-mcp.mjs'

try {
  const { client, operations } = await startLocalVaultMcp()
  process.stdin.once('end', () => {
    operations.lock()
    void client.close()
  })
} catch {
  process.stderr.write('DouBlog 密码库 MCP 启动失败。请检查本机连接配置和密码库模块令牌。\n')
  process.exitCode = 1
}
